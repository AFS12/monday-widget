// Janela de detalhes: briefing + subtarefas + atualizações de um item. Depende de common.js.
// A mesma página serve a janela "detail" (tarefa) e a "subtask" (subtarefa aberta a partir dela).
const { listen, emitTo } = TAURI.event;

const BRIEF_RE = /brief/i;
const WIN = appWindow.label; // "detail" ou "subtask"
const IS_SUBTASK = WIN === 'subtask';

let itemId = new URLSearchParams(location.search).get('id');
let item = null; // dados carregados do monday
let loadSeq = 0;

// ---------------------------------------------------------------- dados

// Campo da foto do usuário varia entre versões da API; cai para "sem foto" se não existir
let PHOTO_FIELD = 'photo_thumb';
// Anexos em respostas: nem toda versão da API expõe "assets" em Reply
let REPLY_ASSETS = true;
const ASSET_FIELDS = 'assets { name public_url file_extension }';

async function fetchItem(id) {
  if (!isId(id)) throw new Error('ID inválido');
  for (;;) {
    try {
      return await queryItem(id);
    } catch (e) {
      if (PHOTO_FIELD && /photo/i.test(String(e))) { PHOTO_FIELD = ''; continue; }
      if (REPLY_ASSETS && /assets/i.test(String(e))) { REPLY_ASSETS = false; continue; }
      throw e;
    }
  }
}

async function queryItem(id) {
  const creator = `creator { name ${PHOTO_FIELD} }`;
  const data = await withSettings((f) => `query {
    me { id }
    items(ids: [${id}]) {
      id name url
      board { id name columns(types: [status, people]) { id title type ${f} } }
      group { title color }
      parent_item { id name }
      subitems {
        id name
        column_values {
          id type text
          column { title }
          ... on StatusValue { label_style { color } }
        }
      }
      column_values {
        id type text
        column { title }
        ... on StatusValue { label_style { color } }
        ... on DateValue { date }
        ... on PeopleValue { persons_and_teams { id kind } }
      }
      updates(limit: 50) {
        id body created_at
        ${creator}
        ${ASSET_FIELDS}
        replies { id body created_at ${creator} ${REPLY_ASSETS ? ASSET_FIELDS : ''} }
      }
    }
  }`);
  const it = data.items?.[0];
  if (!it) throw new Error('Item não encontrado (pode ter sido excluído ou você não tem acesso)');
  it.meId = String(data.me.id);
  return it;
}

// ---------------------------------------------------------------- HTML seguro das atualizações

const ALLOWED_TAGS = new Set([
  'P', 'BR', 'B', 'STRONG', 'I', 'EM', 'U', 'S', 'STRIKE', 'DEL', 'UL', 'OL', 'LI', 'A', 'SPAN', 'DIV',
  'BLOCKQUOTE', 'CODE', 'PRE', 'H1', 'H2', 'H3', 'H4', 'IMG', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TD', 'TH', 'HR',
]);
const DROP_TAGS = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'TEMPLATE', 'NOSCRIPT']);

/** Recria o HTML do monday só com tags/atributos seguros (sem scripts, estilos ou eventos). */
function sanitize(html) {
  const doc = new DOMParser().parseFromString(html || '', 'text/html');
  const frag = document.createDocumentFragment();
  const walk = (src, dst) => {
    for (const n of src.childNodes) {
      if (n.nodeType === Node.TEXT_NODE) { dst.append(document.createTextNode(n.textContent)); continue; }
      if (n.nodeType !== Node.ELEMENT_NODE || DROP_TAGS.has(n.tagName)) continue;
      if (!ALLOWED_TAGS.has(n.tagName)) { walk(n, dst); continue; } // desembrulha tags desconhecidas
      const e = document.createElement(n.tagName);
      if (n.tagName === 'A') {
        const href = n.getAttribute('href') || '';
        if (/^https?:\/\//i.test(href)) { e.dataset.href = href; e.href = '#'; e.title = href; }
      }
      if (n.tagName === 'IMG') {
        const src2 = n.getAttribute('src') || '';
        if (!/^https:\/\//i.test(src2)) continue;
        e.src = src2;
        e.loading = 'lazy';
        e.addEventListener('error', () => e.remove());
      }
      walk(n, e);
      dst.append(e);
    }
  };
  walk(doc.body, frag);
  return frag;
}

// ---------------------------------------------------------------- render

function timeAgo(iso) {
  const d = new Date(iso);
  const s = (Date.now() - d.getTime()) / 1000;
  const rtf = new Intl.RelativeTimeFormat('pt-BR', { numeric: 'auto' });
  if (s < 60) return 'agora';
  if (s < 3600) return rtf.format(-Math.round(s / 60), 'minute');
  if (s < 86400) return rtf.format(-Math.round(s / 3600), 'hour');
  if (s < 7 * 86400) return rtf.format(-Math.round(s / 86400), 'day');
  return d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

function avatar(creator) {
  const photo = creator?.[PHOTO_FIELD];
  if (photo && /^https:\/\//.test(photo)) {
    const img = el('img', 'avatar');
    img.src = photo;
    img.alt = '';
    img.addEventListener('error', () => img.replaceWith(initials(creator)));
    return img;
  }
  return initials(creator);
}

function initials(creator) {
  const name = creator?.name || '?';
  const parts = name.trim().split(/\s+/);
  return el('span', 'avatar', ((parts[0]?.[0] || '') + (parts[1]?.[0] || '')).toUpperCase());
}

function section(title, count) {
  const s = el('section');
  const h = el('h2', null, title);
  if (count != null) h.append(el('span', 'count', String(count)));
  s.append(h);
  return s;
}

function render() {
  const main = $('#content');
  // re-render não pode tirar o foco de quem está escrevendo
  const active = document.activeElement?.closest?.('.composer');
  if (active) {
    const ta = active.querySelector('textarea');
    pendingFocus = { key: active.dataset.key, pos: ta?.selectionStart };
  }
  main.replaceChildren();
  closePicker();
  const it = item;

  $('#crumb').textContent = it.board.name;
  document.title = it.name;

  // --- cabeçalho do item
  const head = el('div', 'item-head');
  if (it.parent_item?.id) {
    // subtarefa: atalho para a tarefa pai (abre/reaproveita a janela de detalhes)
    const parent = el('button', 'parent-link');
    parent.append(icon('corner'), el('span', null, `Subtarefa de: ${it.parent_item.name}`));
    parent.title = 'Abrir a tarefa pai';
    parent.addEventListener('click', () => openItem(it.parent_item.id, 'detail'));
    head.append(parent);
  }
  head.append(el('h1', 'selectable', it.name));
  if (it.group?.title) {
    const g = el('div', 'group', it.group.title);
    if (it.group.color) g.style.setProperty('--gc', it.group.color);
    head.append(g);
  }

  const cvs = it.column_values || [];
  const boardCols = it.board.columns || [];
  const statusCols = boardCols.filter((c) => c.type === 'status').sort(byHint(STATUS_HINT_RE));
  const peopleCols = boardCols.filter((c) => c.type === 'people').sort(byHint(PEOPLE_HINT_RE));
  const primary = STATUS_HINT_RE.test(statusCols[0]?.title || '')
    ? statusCols[0]
    : statusCols.find((c) => cvs.find((v) => v.id === c.id)?.text) || statusCols[0];

  const chips = el('div', 'chips');
  if (primary) {
    const cv = cvs.find((v) => v.id === primary.id);
    const labels = parseLabels(primary.settings_str ?? primary.settings);
    const pill = el('button', 'pill big', cv?.text || 'Definir status');
    pill.style.background = cv?.label_style?.color || 'var(--muted)';
    pill.title = `${primary.title} — clique para alterar`;
    pill.append(icon('chevron'));
    pill.addEventListener('click', () => {
      if (!labels.length) { toast('Não encontrei as opções de status deste quadro', true); return; }
      showStatusPicker(pill, labels, cv?.text, (opt) => updateStatus(primary.id, opt));
    });
    chips.append(pill);
  }
  const dateCv = cvs.filter((v) => v.type === 'date' && v.date)
    .sort((a, b) => (DATE_HINT_RE.test(b.column?.title) ? 1 : 0) - (DATE_HINT_RE.test(a.column?.title) ? 1 : 0))[0];
  if (dateCv) {
    const f = formatDate(dateCv.date);
    const d = el('span', `chip ${f.cls}`, `${dateCv.column?.title || 'Prazo'}: ${f.text}`);
    chips.append(d);
  }
  head.append(chips);

  // --- responsáveis + atribuir/remover
  if (peopleCols.length) {
    const people = peopleMap();
    const { mine } = classifyPeople(people, it.meId);
    const names = peopleCols
      .map((c) => cvs.find((v) => v.id === c.id)?.text)
      .filter((t) => t && t.trim())
      .join(', ');

    const row = el('div', 'people-row');
    const who = el('span', names ? 'people-names' : 'people-names none', names || 'Sem responsável');
    who.prepend(icon('user'));
    who.firstChild.className = 'ico small';
    const btn = el('button', 'btn-small');
    btn.append(icon(mine ? 'userMinus' : 'userPlus'), el('span', null, mine ? 'Remover de mim' : 'Atribuir a mim'));
    btn.addEventListener('click', () => toggleAssign(btn, mine));
    row.append(who, btn);
    head.append(row);
  }

  main.append(head);

  // --- briefing
  const withText = cvs.filter((v) => v.text && v.text.trim());
  let brief = withText.filter((v) => BRIEF_RE.test(v.column?.title || ''));
  if (!brief.length) brief = withText.filter((v) => v.type === 'long_text');

  const sBrief = section('Briefing');
  if (brief.length) {
    for (const b of brief) {
      if (brief.length > 1 || !BRIEF_RE.test(b.column?.title || '')) sBrief.append(el('h3', null, b.column?.title || ''));
      sBrief.append(el('div', 'brief selectable', b.text));
    }
  } else {
    sBrief.append(el('p', 'muted', 'Nenhuma coluna de briefing ou texto longo preenchida neste item.'));
  }
  main.append(sBrief);

  // --- demais colunas (recolhido)
  const shown = new Set([primary?.id, dateCv?.id, ...brief.map((b) => b.id), ...peopleCols.map((c) => c.id)]);
  const others = withText.filter((v) => !shown.has(v.id) && v.type !== 'name');
  if (others.length) {
    const det = el('details', 'cols');
    det.append(el('summary', null, `Outras colunas (${others.length})`));
    const dl = el('dl');
    for (const v of others) {
      dl.append(el('dt', null, v.column?.title || v.id), el('dd', 'selectable', v.text));
    }
    det.append(dl);
    main.append(det);
  }

  // --- subtarefas (antes das atualizações)
  const subs = it.subitems || [];
  if (subs.length) {
    const sSub = section('Subtarefas', subs.length);
    const list = el('ul', 'subtasks');
    for (const s of subs) list.append(renderSubitem(s));
    sSub.append(list);
    main.append(sSub);
  }

  // --- atualizações
  const updates = it.updates || [];
  const sUpd = section('Atualizações', updates.length);
  sUpd.append(renderComposer(''));
  if (!updates.length) sUpd.append(el('p', 'muted', 'Nenhuma atualização ainda.'));
  for (const u of updates) sUpd.append(renderUpdate(u));
  main.append(sUpd);
  applyPendingFocus();

  const now = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  $('#footer').textContent = `Carregado às ${now}`;
}

/** Linha de uma subtarefa: status, nome, responsáveis e prazo. Clique abre na janela de subtarefa. */
function renderSubitem(s) {
  const cvs = s.column_values || [];
  // mesma regra da tarefa: coluna com nome de status primeiro; senão, a primeira preenchida
  const statuses = cvs.filter((v) => v.type === 'status')
    .sort((a, b) => byHint(STATUS_HINT_RE)(a.column || {}, b.column || {}));
  const status = STATUS_HINT_RE.test(statuses[0]?.column?.title || '')
    ? statuses[0]
    : statuses.find((v) => v.text) || statuses[0];
  const people = cvs.filter((v) => v.type === 'people' && v.text?.trim()).map((v) => v.text).join(', ');
  const date = cvs.find((v) => v.type === 'date' && /^\d{4}-\d{2}-\d{2}/.test(v.text || ''));

  const li = el('li', 'subtask');
  li.tabIndex = 0;
  li.title = 'Abrir subtarefa';
  const color = status?.text ? status.label_style?.color : null;
  const bar = el('span', 'bar');
  if (color) bar.style.background = color;
  li.append(bar, el('span', 'name', s.name));

  const meta = el('span', 'meta');
  const pill = el('span', status?.text ? 'pill' : 'pill empty-pill', status?.text || 'Sem status');
  pill.style.background = color || 'var(--muted)';
  meta.append(pill);
  if (people) {
    const p = el('span', 'who', people);
    p.title = people;
    meta.append(p);
  }
  if (date) {
    const f = formatDate(date.text.slice(0, 10));
    meta.append(el('span', `date ${f.cls}`, f.text));
  }
  li.append(meta);

  const open = () => openItem(s.id, 'subtask');
  li.addEventListener('click', open);
  li.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(); });
  return li;
}

function openItem(id, window) {
  invoke('open_detail', { itemId: String(id), window }).catch((err) => toast(String(err), true));
}

/** Avisa a janela de detalhes (tarefa pai) que colunas desta subtarefa mudaram. */
function notifyParent(columns) {
  if (IS_SUBTASK && item?.parent_item?.id) {
    emitTo('detail', 'subitem-changed', { id: item.id, parentId: item.parent_item.id, columns }).catch(() => {});
  }
}

function renderUpdate(u, isReply = false) {
  const card = el('article', isReply ? 'update reply' : 'update');
  const top = el('div', 'u-head');
  top.append(avatar(u.creator), el('span', 'u-name', u.creator?.name || 'Alguém'));
  const when = el('span', 'u-time', timeAgo(u.created_at));
  when.title = new Date(u.created_at).toLocaleString('pt-BR');
  top.append(when);

  const body = el('div', 'u-body selectable');
  body.append(sanitize(u.body));

  card.append(top, body);

  if (u.assets?.length) {
    const files = el('div', 'assets');
    for (const a of u.assets) {
      const ext = (a.file_extension || '').replace('.', '').toLowerCase();
      if (/^(png|jpe?g|gif|webp)$/.test(ext) && a.public_url) {
        const img = el('img', 'thumb');
        img.src = a.public_url;
        img.alt = a.name;
        img.title = a.name;
        img.addEventListener('click', () => openUrl(a.public_url));
        img.addEventListener('error', () => img.remove());
        files.append(img);
      } else {
        const link = el('a', 'file', `📎 ${a.name}`);
        link.href = '#';
        link.dataset.href = a.public_url;
        files.append(link);
      }
    }
    card.append(files);
  }

  for (const r of u.replies || []) card.append(renderUpdate(r, true));

  if (!isReply) {
    if (replyOpen.has(u.id)) {
      card.append(renderComposer(u.id));
    } else {
      const btn = el('button', 'link reply-btn', 'Responder');
      btn.addEventListener('click', () => {
        replyOpen.add(u.id);
        pendingFocus = { key: u.id };
        render();
      });
      card.append(btn);
    }
  }
  return card;
}

// ---------------------------------------------------------------- escrever atualizações / respostas

const MAX_FILE_MB = 50;
const IMAGE_RE = /^image\/(png|jpe?g|gif|webp)$/;
// rascunhos por caixa: '' = nova atualização; id = resposta àquela atualização
const drafts = new Map();
const replyOpen = new Set();
let pendingFocus = null; // { key, pos } — caixa que deve receber o foco após o render

function draft(key) {
  if (!drafts.has(key)) drafts.set(key, { text: '', files: [], sending: false, createdId: null, status: '' });
  return drafts.get(key);
}

function resetDrafts() {
  for (const d of drafts.values()) for (const f of d.files) if (f.url) URL.revokeObjectURL(f.url);
  drafts.clear();
  replyOpen.clear();
  pendingFocus = null;
}

function applyPendingFocus() {
  if (!pendingFocus) return;
  const ta = document.querySelector(`.composer[data-key="${CSS.escape(pendingFocus.key)}"] textarea`);
  if (ta && !ta.disabled) {
    ta.focus();
    const pos = pendingFocus.pos ?? ta.value.length;
    ta.setSelectionRange(pos, pos);
  }
  pendingFocus = null;
}

function renderComposer(key) {
  const d = draft(key);
  const isReplyBox = key !== '';
  const box = el('div', isReplyBox ? 'composer reply-box' : 'composer');
  box.dataset.key = key;

  const ta = el('textarea', 'selectable');
  ta.placeholder = d.createdId
    ? 'Texto já publicado — envie de novo para tentar os anexos'
    : isReplyBox ? 'Escreva uma resposta…' : 'Escreva uma atualização…';
  ta.value = d.text;
  ta.disabled = d.sending || !!d.createdId;
  const autosize = () => { ta.style.height = 'auto'; ta.style.height = `${Math.min(ta.scrollHeight + 2, 240)}px`; };
  ta.addEventListener('input', () => { d.text = ta.value; autosize(); });
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(key); }
    if (e.key === 'Escape') {
      e.stopPropagation();
      if (isReplyBox && !d.text.trim() && !d.files.length) closeReply(key); else ta.blur();
    }
  });
  ta.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) { e.preventDefault(); addFiles(key, files); }
  });
  requestAnimationFrame(autosize);

  // arrastar arquivos para a caixa
  box.addEventListener('dragover', (e) => {
    if (![...e.dataTransfer.types].includes('Files')) return;
    e.preventDefault();
    box.classList.add('drag');
  });
  box.addEventListener('dragleave', (e) => { if (!box.contains(e.relatedTarget)) box.classList.remove('drag'); });
  box.addEventListener('drop', (e) => {
    e.preventDefault();
    box.classList.remove('drag');
    if (e.dataTransfer.files.length) addFiles(key, [...e.dataTransfer.files]);
  });

  const atts = el('div', 'attachments');
  renderAttachments(key, atts);

  const bar = el('div', 'composer-bar');
  const picker = el('input');
  picker.type = 'file';
  picker.multiple = true;
  picker.hidden = true;
  picker.addEventListener('change', () => { addFiles(key, [...picker.files]); picker.value = ''; });
  const attach = el('button', 'icon-btn');
  attach.type = 'button';
  attach.title = 'Anexar arquivo ou imagem (também dá para colar ou arrastar)';
  attach.append(icon('clip'));
  attach.disabled = d.sending;
  attach.addEventListener('click', () => picker.click());

  const hint = el('span', 'composer-hint', d.status || 'Ctrl+Enter para enviar');
  bar.append(picker, attach, hint);

  if (isReplyBox) {
    const cancel = el('button', 'btn-small ghost', 'Cancelar');
    cancel.disabled = d.sending;
    cancel.addEventListener('click', () => closeReply(key));
    bar.append(cancel);
  }
  const sendBtn = el('button', 'btn-small primary', d.sending ? 'Enviando…' : isReplyBox ? 'Responder' : 'Publicar');
  sendBtn.disabled = d.sending;
  sendBtn.addEventListener('click', () => send(key));
  bar.append(sendBtn);

  box.append(ta, atts, bar);
  return box;
}

function renderAttachments(key, container) {
  const d = draft(key);
  container.replaceChildren();
  container.hidden = !d.files.length;
  d.files.forEach((f, i) => {
    const chip = el('div', f.url ? 'att image' : 'att');
    if (f.url) {
      const img = el('img');
      img.src = f.url;
      img.alt = f.file.name;
      chip.append(img);
    } else {
      chip.append(el('span', 'att-name', `📎 ${f.file.name}`));
    }
    chip.title = `${f.file.name} · ${formatSize(f.file.size)}`;
    const rm = el('button', 'att-rm', '×');
    rm.title = 'Remover anexo';
    rm.disabled = d.sending;
    rm.addEventListener('click', () => {
      if (f.url) URL.revokeObjectURL(f.url);
      d.files.splice(i, 1);
      renderAttachments(key, container);
    });
    chip.append(rm);
    container.append(chip);
  });
}

function formatSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function addFiles(key, files) {
  const d = draft(key);
  if (d.sending) return;
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  for (const file of files) {
    if (file.size > MAX_FILE_MB * 1024 * 1024) { toast(`${file.name}: maior que ${MAX_FILE_MB} MB`, true); continue; }
    let f = file;
    // imagem colada vem como "image.png"; um nome com data facilita achar no monday
    if (!file.name || /^image\.\w+$/i.test(file.name)) {
      const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
      f = new File([file], `imagem-${stamp}.${ext}`, { type: file.type });
    }
    d.files.push({ file: f, url: IMAGE_RE.test(f.type) ? URL.createObjectURL(f) : null });
  }
  const atts = document.querySelector(`.composer[data-key="${CSS.escape(key)}"] .attachments`);
  if (atts) renderAttachments(key, atts);
}

function closeReply(key) {
  const d = drafts.get(key);
  if (d?.sending) return;
  if (d) for (const f of d.files) if (f.url) URL.revokeObjectURL(f.url);
  drafts.delete(key);
  replyOpen.delete(key);
  render();
}

/** Texto simples → HTML do monday: uma linha por parágrafo, links clicáveis. */
function toHtml(text) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return text.split(/\r?\n/).map((line) => {
    if (!line.trim()) return '<p><br></p>';
    const html = esc(line).replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"]/g, (u) => `<a href="${u}">${u}</a>`);
    return `<p>${html}</p>`;
  }).join('');
}

function refreshComposer(key) {
  const old = document.querySelector(`.composer[data-key="${CSS.escape(key)}"]`);
  if (old) old.replaceWith(renderComposer(key));
}

async function send(key) {
  const d = draft(key);
  if (d.sending || !item) return;
  const text = d.text.trim();
  if (!text && !d.files.length && !d.createdId) return;
  const forItem = item.id;

  d.sending = true;
  d.status = 'Enviando…';
  refreshComposer(key);
  try {
    if (!d.createdId) {
      // o monday exige corpo; só anexos → lista os nomes
      const body = text ? toHtml(text) : `<p>📎 ${d.files.map((f) => f.file.name).join(', ').replace(/[<>&]/g, '')}</p>`;
      const data = await invoke('monday_query', {
        query: 'mutation ($item: ID!, $body: String!, $parent: ID) { create_update(item_id: $item, body: $body, parent_id: $parent) { id } }',
        variables: { item: forItem, body, parent: key || null },
      });
      d.createdId = String(data.create_update.id);
      d.text = '';
    }
    // envia um por vez; os que já foram saem da lista (num novo envio só os que faltam)
    while (d.files.length) {
      const f = d.files[0];
      d.status = `Enviando ${f.file.name}…`;
      refreshComposer(key);
      const bytes = new Uint8Array(await f.file.arrayBuffer());
      await invoke('monday_upload', bytes, {
        headers: { 'x-update-id': d.createdId, 'x-file-name': encodeURIComponent(f.file.name) },
      });
      if (f.url) URL.revokeObjectURL(f.url);
      d.files.shift();
    }
    drafts.delete(key);
    replyOpen.delete(key);
    toast(key ? 'Resposta enviada' : 'Atualização publicada');
    if (item?.id === forItem) await load(null, { keepScroll: true });
  } catch (err) {
    d.sending = false;
    d.status = d.createdId ? 'Texto publicado; falhou um anexo' : '';
    toast(d.createdId ? `Texto publicado, mas o anexo falhou: ${err}` : `Não foi possível enviar: ${err}`, true);
    if (item?.id === forItem) refreshComposer(key);
  }
}

function renderError(err) {
  const main = $('#content');
  main.replaceChildren(el('div', 'banner', `⚠ ${err}`));
  $('#footer').textContent = '';
}

// ---------------------------------------------------------------- ações

async function load(id, { keepScroll = false } = {}) {
  if (id && String(id) !== itemId) resetDrafts(); // outro item: rascunhos não se misturam
  if (id) itemId = String(id);
  const seq = ++loadSeq;
  $('#btn-reload').classList.add('spin');
  if (!item || item.id !== itemId) $('#content').replaceChildren(el('div', 'empty', 'Carregando…'));
  try {
    const it = await fetchItem(itemId);
    if (seq !== loadSeq) return; // outro item foi aberto enquanto carregava
    item = it;
    const top = $('#content').scrollTop;
    render();
    $('#content').scrollTop = keepScroll ? top : 0;
  } catch (err) {
    if (seq === loadSeq) renderError(err);
  } finally {
    if (seq === loadSeq) $('#btn-reload').classList.remove('spin');
  }
}

async function updateStatus(columnId, opt) {
  try {
    const res = await changeStatus(item.board.id, item.id, columnId, opt.label);
    const cv = item.column_values.find((v) => v.id === columnId);
    if (cv) {
      cv.text = res.status;
      cv.label_style = { color: res.color || opt.color };
    }
    render();
    toast(`Status: ${res.status}`);
    emitTo('main', 'item-changed', { id: item.id, status: res.status, color: res.color || opt.color }).catch(() => {});
    notifyParent({ [columnId]: { text: res.status, color: res.color || opt.color } });
  } catch (err) {
    toast(`Não foi possível alterar: ${err}`, true);
  }
}

function peopleMap() {
  const map = {};
  for (const c of (item.board.columns || []).filter((col) => col.type === 'people')) {
    map[c.id] = normPersons(item.column_values.find((v) => v.id === c.id)?.persons_and_teams);
  }
  return map;
}

async function toggleAssign(btn, wasMine) {
  btn.disabled = true;
  try {
    const people = peopleMap();
    const mainCol = (item.board.columns || []).filter((c) => c.type === 'people').sort(byHint(PEOPLE_HINT_RE))[0].id;
    const res = wasMine
      ? await unassignMe(item.board.id, item.id, people, item.meId)
      : await assignMe(item.board.id, item.id, people, mainCol, item.meId);

    for (const [col, persons] of Object.entries(res.people)) {
      const cv = item.column_values.find((v) => v.id === col);
      if (!cv) continue;
      cv.persons_and_teams = persons;
      if (col in res.texts) cv.text = res.texts[col];
    }
    render();
    const { unassigned } = classifyPeople(res.people, item.meId);
    toast(wasMine ? (unassigned ? 'Removido de você — agora sem responsável' : 'Removido de você') : 'Atribuído a você');
    emitTo('main', 'item-changed', { id: item.id, people: res.people }).catch(() => {});
    notifyParent(Object.fromEntries(Object.entries(res.texts).map(([col, text]) => [col, { text }])));
  } catch (err) {
    btn.disabled = false;
    toast(`Não foi possível alterar: ${err}`, true);
  }
}

// links dentro das atualizações abrem no navegador padrão
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-href]');
  if (!a) return;
  e.preventDefault();
  openUrl(a.dataset.href);
});

$('#btn-close').addEventListener('click', () => appWindow.close());
$('#btn-reload').addEventListener('click', () => load());
$('#btn-open').addEventListener('click', () => item && openUrl(item.url));
$('#btn-copy').addEventListener('click', async () => {
  if (!item) return;
  await copyText(item.url);
  toast('Link copiado');
});
$('#grip').addEventListener('mousedown', (e) => {
  e.preventDefault();
  appWindow.startResizeDragging('SouthEast');
});
$('#content').addEventListener('scroll', closePicker);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !document.querySelector('.picker') && !e.target.closest?.('textarea')) appWindow.close();
});

listen(`load-${WIN}`, ({ payload }) => load(payload));

// a janela de subtarefa alterou status/responsáveis: atualiza a linha na lista de subtarefas
listen('subitem-changed', ({ payload }) => {
  if (IS_SUBTASK || !item || String(payload.parentId) !== item.id) return;
  const sub = (item.subitems || []).find((s) => s.id === String(payload.id));
  if (!sub) return;
  for (const [col, v] of Object.entries(payload.columns || {})) {
    const cv = sub.column_values.find((c) => c.id === col);
    if (!cv) continue;
    cv.text = v.text;
    if (v.color) cv.label_style = { color: v.color };
  }
  render();
});

load();

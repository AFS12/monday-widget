// Janela principal: lista "Meus itens". Depende de common.js.
const { listen } = TAURI.event;

// localStorage só para preferências e cache da lista (o token NÃO fica aqui)
const store = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v === null ? fallback : JSON.parse(v);
    } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* sem armazenamento */ }
  },
};

const BOARDS_PER_REQUEST = 4;

let settings = { interval: 5, showDone: false, showUnassigned: false, onTop: false, ...store.get('settings', {}) };
let cache = store.get('cache', null); // { me, items, labels, at }
let timer = null;
let loading = false;
let lastError = null;
// Pessoa cujas tarefas estão na lista. null = eu. Não é salvo: ao abrir, sempre começa em mim.
let viewUserId = null;
// Usuários da conta para o autocomplete: { at, list: [{ id, name, photo }] }, renovado 1x por dia
let users = store.get('users', null);
const USERS_TTL = 24 * 60 * 60 * 1000;

const targetId = () => viewUserId || cache?.meId;
const viewingMe = () => !viewUserId || viewUserId === cache?.meId;

/** O item está atribuído à pessoa selecionada no filtro? */
const isHit = (i) => (i.people && cache?.targetId ? classifyPeople(i.people, cache.targetId).mine : i.mine !== false);

/** Só a lista "minha" vai para o disco (é a que aparece ao abrir o app). */
function saveCache() {
  if (cache && (!cache.targetId || cache.targetId === cache.meId)) store.set('cache', cache);
}

function personName(id) {
  if (!cache || String(id) === cache.meId) return 'você';
  return users?.list.find((p) => p.id === String(id))?.name || 'esta pessoa';
}

let usersLoading = null;
/** Todos os usuários (não convidados) da conta, paginando a API. */
function loadUsers(force = false) {
  if (!force && users && Date.now() - users.at < USERS_TTL) return Promise.resolve(users);
  if (usersLoading) return usersLoading;
  const run = async (photo) => {
    const list = [];
    for (let page = 1; page <= 50; page++) {
      const d = await gql(`query { users(kind: non_guests, limit: 200, page: ${page}) { id name ${photo} } }`);
      const chunk = d.users || [];
      for (const u of chunk) {
        list.push({ id: String(u.id), name: u.name, photo: u[photo] || null });
      }
      if (chunk.length < 200) break;
    }
    return list.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  };
  usersLoading = (async () => {
    let list;
    try {
      list = await run('photo_thumb_small');
    } catch (e) {
      if (!/photo/i.test(String(e))) throw e;
      list = await run(''); // versão da API sem o campo de foto
    }
    users = { at: Date.now(), list };
    store.set('users', users);
    return users;
  })().finally(() => { usersLoading = null; });
  return usersLoading;
}

// ---------------------------------------------------------------- monday API

/** Filtro de quadros conforme a área de trabalho/quadros escolhidos nas configurações. */
function boardScope() {
  const ws = settings.workspaceId;
  if (!ws || !isId(ws)) return 'limit: 100, state: active, order_by: used_at'; // tudo (lento)
  const ids = (settings.boardIds || []).filter(isId);
  if (ids.length) return `ids: [${ids.join(', ')}], limit: 100`;
  return `workspace_ids: [${ws}], limit: 100, state: active`;
}

/** target = id da pessoa cujas tarefas buscar (null = eu) */
async function fetchMyItems(onPartial, target) {
  const base = await withSettings((f) => `query {
    me { id name }
    boards(${boardScope()}) {
      id name type
      columns(types: [people, status, date]) { id title type ${f} }
    }
  }`);

  const meId = String(base.me.id);
  const tId = target ? String(target) : meId;
  const labels = {};
  const boards = (base.boards || []).filter(
    (b) => b.type !== 'document' && b.columns.some((c) => c.type === 'people'),
  );

  for (const b of boards) prepareBoard(b, labels);

  // 1ª etapa: atribuídos à pessoa (rápido; já mostra na tela)
  const mine = await queryItems(boards, tId, meId, 'mine', labels);
  const result = {
    me: base.me.name, meId, targetId: tId,
    items: mine, labels, at: Date.now(),
  };

  // 2ª etapa: sem responsável, nos mesmos quadros
  if (settings.showUnassigned) {
    onPartial?.(result);
    const free = await queryItems(boards, tId, meId, 'unassigned', labels);
    const seen = new Set(mine.map((i) => i.id));
    result.items = mine.concat(free.filter((i) => !seen.has(i.id)));
    result.at = Date.now();
  }
  return result;
}

function prepareBoard(b, labels) {
  const statusCols = b.columns.filter((c) => c.type === 'status').sort(byHint(STATUS_HINT_RE));
  const dateCols = b.columns.filter((c) => c.type === 'date').sort(byHint(DATE_HINT_RE));
  const people = b.columns.filter((c) => c.type === 'people').sort(byHint(PEOPLE_HINT_RE));
  b._statusCols = statusCols.map((c) => c.id);
  b._statusHinted = statusCols.length > 0 && STATUS_HINT_RE.test(statusCols[0].title);
  b._dateCols = dateCols.map((c) => c.id);
  b._peopleCols = people.map((c) => c.id);
  for (const c of statusCols) labels[`${b.id}:${c.id}`] = parseLabels(c.settings_str ?? c.settings);
}

/** mode "mine" = atribuídos a `tId` (eu ou a pessoa do filtro); "unassigned" = todas as colunas de pessoas vazias */
async function queryItems(boards, tId, meId, mode, labels) {
  const items = [];
  for (let i = 0; i < boards.length; i += BOARDS_PER_REQUEST) {
    const chunk = boards.slice(i, i + BOARDS_PER_REQUEST);

    const parts = chunk.map((b, idx) => {
      const rules = b._peopleCols
        .map((pid) => (mode === 'mine'
          ? `{column_id: ${gstr(pid)}, compare_value: [${gstr('person-' + tId)}], operator: any_of}`
          : `{column_id: ${gstr(pid)}, compare_value: [], operator: is_empty}`))
        .join(', ');
      // "mine": basta uma coluna me conter (or); "unassigned": todas vazias (and)
      const op = mode === 'mine' ? 'or' : 'and';
      const ids = [...b._statusCols, ...b._dateCols, ...b._peopleCols];
      const cols = `column_values(ids: [${ids.map(gstr).join(', ')}]) {
             id text
             ... on StatusValue { label_style { color } }
             ... on DateValue { date }
             ... on PeopleValue { persons_and_teams { id kind } }
           }`;

      return `b${idx}: boards(ids: [${b.id}]) {
        items_page(limit: 100, query_params: { operator: ${op}, rules: [${rules}] }) {
          items { id name url ${cols} }
        }
      }`;
    });

    const data = await gql(`query { ${parts.join('\n')} }`);

    chunk.forEach((b, idx) => {
      const page = data[`b${idx}`]?.[0]?.items_page;
      for (const it of page?.items || []) {
        const byId = Object.fromEntries((it.column_values || []).map((c) => [c.id, c]));
        // coluna "Status" (pelo nome) tem prioridade; senão, a primeira que tiver valor
        const stId = b._statusHinted
          ? b._statusCols[0]
          : b._statusCols.find((id) => byId[id]?.text) || b._statusCols[0] || null;
        const dtId = b._dateCols.find((id) => byId[id]?.date);
        const st = stId ? byId[stId] : null;
        const status = st?.text || '';

        const peopleMap = {};
        for (const pid of b._peopleCols) peopleMap[pid] = normPersons(byId[pid]?.persons_and_teams);
        const cls = classifyPeople(peopleMap, meId);
        if (mode === 'mine' ? !classifyPeople(peopleMap, tId).mine : !cls.unassigned) continue;

        items.push({
          id: it.id,
          name: it.name,
          url: it.url,
          boardId: b.id,
          board: b.name.replace(/^Subitems of /i, '↳ '),
          statusCol: stId,
          status,
          color: st?.label_style?.color || null,
          date: dtId ? byId[dtId].date : null,
          done: isDoneStatus(labels[`${b.id}:${stId}`], status),
          people: peopleMap,
          peopleCol: b._peopleCols[0],
          mine: cls.mine,
          unassigned: cls.unassigned,
        });
      }
    });
  }
  return items;
}

const isVisible = (i) =>
  (settings.showDone || !i.done) && (isHit(i) || (settings.showUnassigned && i.unassigned));

function listTitle() {
  return viewingMe() ? 'Meus itens' : `Itens de ${personName(viewUserId).split(' ')[0]}`;
}

// ---------------------------------------------------------------- filtro por pessoa (autocomplete)

const fold = (s) => (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

function personAvatar(p) {
  if (p?.photo && /^https:\/\//.test(p.photo)) {
    const img = el('img', 'avatar');
    img.src = p.photo;
    img.alt = '';
    img.addEventListener('error', () => img.replaceWith(personInitials(p)));
    return img;
  }
  return personInitials(p);
}

function personInitials(p) {
  const parts = (p?.name || '?').trim().split(/\s+/);
  return el('span', 'avatar', ((parts[0]?.[0] || '') + (parts[1]?.[0] || '')).toUpperCase());
}

const meEntry = () => {
  const u = users?.list.find((p) => p.id === cache.meId);
  return { id: cache.meId, name: cache.me, photo: u?.photo || null };
};

/** Campo fechado: avatar + nome da pessoa atual. */
function renderPersonFilter() {
  const bar = $('#filter-bar');
  bar.hidden = !cache?.meId;
  if (bar.hidden) return;
  const input = $('#person-input');
  const current = viewingMe() ? meEntry() : (users?.list.find((p) => p.id === viewUserId) || { id: viewUserId, name: personName(viewUserId) });
  $('#person-avatar').replaceChildren(personAvatar(current));
  if (document.activeElement !== input) input.value = viewingMe() ? `Eu (${cache.me})` : current.name;
  $('#person-clear').hidden = viewingMe();
}

let menuIndex = 0;

function personMatches() {
  const q = fold($('#person-input').value.trim());
  const me = meEntry();
  const others = (users?.list || []).filter((p) => p.id !== cache.meId);
  const all = [{ ...me, name: `Eu (${me.name})`, search: fold(`eu ${me.name}`) }, ...others];
  if (!q) return all.slice(0, 80);
  // começa com o termo primeiro, depois "contém" (em qualquer parte do nome)
  const words = q.split(/\s+/);
  const hits = all.filter((p) => { const n = p.search || fold(p.name); return words.every((w) => n.includes(w)); });
  hits.sort((a, b) => (fold(b.name).startsWith(q) ? 1 : 0) - (fold(a.name).startsWith(q) ? 1 : 0));
  return hits.slice(0, 80);
}

function renderPersonMenu() {
  const menu = $('#person-menu');
  const matches = personMatches();
  menu.replaceChildren();
  menuIndex = Math.min(menuIndex, Math.max(0, matches.length - 1));
  if (!users) menu.append(el('div', 'pm-empty', usersLoading ? 'Carregando pessoas…' : 'Não foi possível carregar as pessoas'));
  else if (!matches.length) menu.append(el('div', 'pm-empty', 'Ninguém encontrado'));
  matches.forEach((p, i) => {
    const current = p.id === (viewUserId || cache.meId);
    const b = el('button', `pm-opt${i === menuIndex ? ' active' : ''}${current ? ' current' : ''}`);
    b.type = 'button';
    b.append(personAvatar(p), el('span', 'pm-name', p.name));
    // mousedown: escolhe antes do blur do campo fechar o menu
    b.addEventListener('mousedown', (e) => { e.preventDefault(); pickPerson(p.id); });
    b.addEventListener('mousemove', () => {
      if (menuIndex === i) return;
      menuIndex = i;
      menu.querySelectorAll('.pm-opt').forEach((o, j) => o.classList.toggle('active', j === i));
    });
    menu.append(b);
  });
  // fixed: a lista pode ser curta e o menu não pode ficar cortado pelo scroll dela
  const r = $('.person-box').getBoundingClientRect();
  menu.style.left = `${r.left}px`;
  menu.style.top = `${r.bottom + 4}px`;
  menu.style.width = `${r.width}px`;
  menu.style.maxHeight = `${Math.max(120, window.innerHeight - r.bottom - 40)}px`;
  menu.hidden = false;
  menu._matches = matches;
}

function closePersonMenu() {
  $('#person-menu').hidden = true;
}

function pickPerson(id) {
  closePersonMenu();
  $('#person-input').blur();
  setViewUser(id);
  renderPersonFilter();
}

$('#person-input').addEventListener('focus', (e) => {
  e.target.value = '';
  menuIndex = 0;
  renderPersonMenu();
  loadUsers().then(() => { if (document.activeElement === e.target) renderPersonMenu(); })
    .catch((err) => { toast(`Pessoas: ${err}`, true); renderPersonMenu(); });
});
$('#person-input').addEventListener('input', () => { menuIndex = 0; renderPersonMenu(); });
$('#person-input').addEventListener('blur', () => { closePersonMenu(); renderPersonFilter(); });
$('#person-input').addEventListener('keydown', (e) => {
  const menu = $('#person-menu');
  const n = menu._matches?.length || 0;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!n) return;
    menuIndex = (menuIndex + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
    menu.querySelectorAll('.pm-opt').forEach((o, j) => o.classList.toggle('active', j === menuIndex));
    menu.querySelectorAll('.pm-opt')[menuIndex]?.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter') {
    e.preventDefault();
    const p = menu._matches?.[menuIndex];
    if (p) pickPerson(p.id);
  } else if (e.key === 'Escape') {
    e.target.blur();
  }
});
$('#person-clear').addEventListener('click', () => pickPerson(cache.meId));

/** Troca a pessoa da lista: mostra o que der na hora e busca a lista dela. */
function setViewUser(id) {
  if (!cache) return;
  const next = String(id) === cache.meId ? null : String(id);
  if (next === viewUserId) return;
  viewUserId = next;
  const saved = next ? null : store.get('cache', null);
  cache = saved && saved.meId === cache.meId
    ? saved
    : { ...cache, targetId: next || cache.meId, items: [] };
  if (!$('#view-list').hidden) $('#title').textContent = listTitle();
  render();
  refresh();
}

// ---------------------------------------------------------------- render

function sortItems(a, b) {
  if (a.done !== b.done) return a.done ? 1 : -1;
  if (!a.date && !b.date) return a.name.localeCompare(b.name, 'pt-BR');
  if (!a.date) return 1;
  if (!b.date) return -1;
  return a.date.localeCompare(b.date);
}

function render() {
  const list = $('#items');
  const empty = $('#empty');
  const banner = $('#banner');
  closePicker();
  list.replaceChildren();

  banner.hidden = !lastError;
  banner.textContent = lastError ? `⚠ ${lastError}` : '';

  renderPersonFilter();
  if (!$('#view-list').hidden) $('#title').textContent = listTitle();

  if (!cache) {
    empty.hidden = false;
    empty.textContent = loading ? 'Carregando seus itens…' : 'Nenhum dado ainda.';
    $('#count').textContent = '';
    return;
  }

  const visible = cache.items.filter(isVisible).sort(sortItems);
  $('#count').textContent = String(visible.length);

  const who = personName(targetId());
  empty.hidden = visible.length > 0;
  if (loading && !visible.length) empty.textContent = 'Carregando…';
  else empty.textContent = settings.showUnassigned
    ? `Nada atribuído a ${who} nem sem responsável. 🎉`
    : `Nada atribuído a ${who} por aqui. 🎉`;

  const mine = visible.filter(isHit);
  const free = visible.filter((i) => !isHit(i));
  const withHeaders = settings.showUnassigned && free.length > 0;

  const header = viewingMe() ? 'Atribuídos a mim' : `Atribuídos a ${who.split(' ')[0]}`;
  if (withHeaders && mine.length) list.append(sectionHeader(header, mine.length));
  for (const item of mine) list.append(renderItem(item));
  if (withHeaders) list.append(sectionHeader('Sem responsável', free.length));
  for (const item of free) list.append(renderItem(item));
}

function sectionHeader(text, n) {
  const li = el('li', 'section-title', text);
  li.append(el('span', 'count', String(n)));
  return li;
}

function renderItem(item) {
  const li = el('li', item.done ? 'done' : '');
  li.title = `${item.name}\n${item.board}\n\nClique para ver briefing e atualizações`;

  const bar = el('span', 'bar');
  if (item.color) { bar.style.background = item.color; bar.style.opacity = 1; }

  const name = el('span', 'name', item.name);

  const date = el('span', 'date');
  if (item.date) {
    const f = formatDate(item.date);
    date.textContent = f.text;
    if (f.cls && !item.done) date.classList.add(f.cls);
  }

  const meta = el('span', 'meta');
  const labels = cache.labels?.[`${item.boardId}:${item.statusCol}`] || [];
  if (item.statusCol) {
    const pill = el('button', 'pill', item.status || 'Definir status');
    pill.style.background = item.color || 'var(--muted)';
    if (!item.status) pill.classList.add('empty-pill');
    pill.title = labels.length ? 'Alterar status' : 'Status';
    pill.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!labels.length) { toast('Não encontrei as opções de status deste quadro', true); return; }
      showStatusPicker(pill, labels, item.status, (opt) => updateStatus(item, opt));
    });
    meta.append(pill);
  }
  meta.append(el('span', 'board', item.board));

  const actions = el('span', 'row-actions');

  if (item.peopleCol && cache.meId) {
    const mineNow = item.mine !== false;
    const assign = el('button', 'icon-btn');
    assign.title = mineNow ? 'Remover de mim' : 'Atribuir a mim';
    assign.append(icon(mineNow ? 'userMinus' : 'userPlus'));
    assign.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleAssign(item, assign);
    });
    actions.append(assign);
  }

  const copy = el('button', 'icon-btn copy');
  copy.title = 'Copiar link da tarefa';
  copy.append(icon('copy'));
  copy.addEventListener('click', async (e) => {
    e.stopPropagation();
    await copyText(item.url);
    copy.replaceChildren(icon('check'));
    copy.classList.add('ok');
    toast('Link copiado');
    setTimeout(() => { copy.replaceChildren(icon('copy')); copy.classList.remove('ok'); }, 1500);
  });

  actions.append(copy);
  li.append(bar, name, date, meta, actions);
  li.addEventListener('click', () => {
    invoke('open_detail', { itemId: item.id }).catch((err) => toast(String(err), true));
  });
  return li;
}

async function updateStatus(item, opt) {
  const prev = { status: item.status, color: item.color, done: item.done };
  const labels = cache.labels?.[`${item.boardId}:${item.statusCol}`];
  // atualização otimista: muda na hora e desfaz se der erro
  Object.assign(item, { status: opt.label, color: opt.color || item.color, done: isDoneStatus(labels, opt.label) });
  render();
  try {
    const res = await changeStatus(item.boardId, item.id, item.statusCol, opt.label);
    Object.assign(item, { status: res.status, color: res.color || item.color, done: isDoneStatus(labels, res.status) });
    saveCache();
    render();
    toast(`Status: ${res.status}`);
  } catch (err) {
    Object.assign(item, prev);
    render();
    toast(`Não foi possível alterar: ${err}`, true);
  }
}

function applyPeople(item, people) {
  item.people = people;
  const c = classifyPeople(people, cache.meId);
  item.mine = c.mine;
  item.unassigned = c.unassigned;
}

async function toggleAssign(item, btn) {
  const wasMine = item.mine !== false;
  btn.disabled = true;
  try {
    // itens de um cache antigo podem não ter o mapa de pessoas
    if (!item.people) throw new Error('Atualize a lista e tente de novo');
    const res = wasMine
      ? await unassignMe(item.boardId, item.id, item.people, cache.meId)
      : await assignMe(item.boardId, item.id, item.people, item.peopleCol, cache.meId);
    applyPeople(item, res.people);
    saveCache();
    render();
    if (wasMine) {
      toast(item.unassigned ? 'Removido de você — agora sem responsável' : 'Removido de você');
    } else {
      toast('Atribuído a você');
    }
  } catch (err) {
    btn.disabled = false;
    toast(`Não foi possível alterar: ${err}`, true);
  }
}

function setFooter() {
  const s = $('#status');
  if (loading) { s.textContent = 'Atualizando…'; return; }
  if (!cache) { s.textContent = ''; return; }
  const t = new Date(cache.at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  s.textContent = `Atualizado às ${t}`;
}

// ---------------------------------------------------------------- ações

let refreshQueued = false;

async function refresh() {
  if (loading) { refreshQueued = true; return; } // roda de novo assim que a atual terminar
  loading = true;
  $('#btn-refresh').classList.add('spin');
  setFooter();
  render();
  const forUser = viewUserId; // se o filtro mudar no meio, o resultado é descartado
  const stale = () => forUser !== viewUserId;
  try {
    const result = await fetchMyItems((partial) => {
      if (stale()) return;
      // 1ª etapa pronta: mostra as atribuídas já, mantendo as "sem responsável" anteriores até chegar a 2ª
      const prevFree = (cache?.items || []).filter((i) => i.unassigned);
      const seen = new Set(partial.items.map((i) => i.id));
      cache = { ...partial, items: partial.items.concat(prevFree.filter((i) => !seen.has(i.id))) };
      render();
    }, forUser);
    if (stale()) {
      refreshQueued = true;
    } else {
      cache = result;
      saveCache();
    }
    lastError = null;
  } catch (err) {
    lastError = String(err);
  } finally {
    loading = false;
    $('#btn-refresh').classList.remove('spin');
    render();
    setFooter();
    if (refreshQueued) { refreshQueued = false; refresh(); }
  }
}

function schedule() {
  clearInterval(timer);
  timer = setInterval(() => {
    if (!document.hidden) refresh(); // oculto = não gasta rede nem CPU
  }, settings.interval * 60 * 1000);
}

// Modo "fixo na área de trabalho": fica na frente enquanto em foco e
// volta para o fundo quando o usuário clica em outra janela.
async function applyPin() {
  $('#btn-pin').classList.toggle('on', settings.onTop);
  try {
    if (settings.onTop) {
      await appWindow.setAlwaysOnBottom(false);
      await appWindow.setAlwaysOnTop(true);
    } else {
      await appWindow.setAlwaysOnTop(false); // vai para o fundo no próximo "blur"
    }
  } catch (e) { console.error(e); }
}

appWindow.onFocusChanged(({ payload: focused }) => {
  if (!focused) closePicker();
  if (settings.onTop) return;
  appWindow.setAlwaysOnBottom(!focused).catch(console.error);
});

// ---------------------------------------------------------------- configurações

async function showSettings(message) {
  $('#view-list').hidden = true;
  $('#view-settings').hidden = false;
  $('#title').textContent = 'Configurações';
  $('#count').textContent = '';
  $('#token').value = '';
  const hasToken = await invoke('has_token');
  $('#token').placeholder = hasToken ? '•••••••• (salvo; cole outro para trocar)' : 'Cole aqui o token pessoal';
  $('#btn-cancel').hidden = !hasToken;
  $('#btn-clear').hidden = !hasToken;
  $('#interval').value = String(settings.interval);
  $('#show-done').checked = settings.showDone;
  $('#show-unassigned').checked = settings.showUnassigned;
  loadWorkspaces();
  try { $('#autostart').checked = await invoke('plugin:autostart|is_enabled'); } catch { /* ignora */ }
  setMsg(message || '');
}

function showList() {
  $('#view-settings').hidden = true;
  $('#view-list').hidden = false;
  $('#title').textContent = listTitle();
  render();
}

// ---- área de trabalho + quadros
let workspacesLoaded = false;
let boardLoadSeq = 0;

async function loadWorkspaces() {
  const sel = $('#workspace');
  if (!workspacesLoaded) {
    try {
      const d = await gql('query { workspaces(limit: 200) { id name } }');
      const list = (d.workspaces || []).sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
      sel.replaceChildren(new Option('Todas as áreas (mais lento)', ''), ...list.map((w) => new Option(w.name, w.id)));
      workspacesLoaded = true;
    } catch (e) {
      setMsg(`Não foi possível carregar as áreas de trabalho: ${e}`, true);
    }
  }
  sel.value = settings.workspaceId || '';
  if (sel.value !== (settings.workspaceId || '')) sel.value = ''; // área não existe mais
  await loadBoards(sel.value, settings.boardIds || []);
}

async function loadBoards(wsId, selectedIds) {
  const picker = $('#board-picker');
  const list = $('#board-list');
  $('#board-filter').value = '';
  picker.hidden = !wsId;
  if (!wsId || !isId(wsId)) return;

  const seq = ++boardLoadSeq;
  list.replaceChildren(el('p', 'muted', 'Carregando quadros…'));
  try {
    const d = await gql(`query { boards(workspace_ids: [${wsId}], state: active, limit: 200) { id name type } }`);
    if (seq !== boardLoadSeq) return; // trocou de área enquanto carregava
    const selected = new Set(selectedIds.map(String));
    // só quadros de verdade (sem documentos, dashboards e subelementos)
    const boards = (d.boards || [])
      .filter((b) => b.type === 'board')
      .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
    list.replaceChildren();
    if (!boards.length) list.append(el('p', 'muted', 'Nenhum quadro nesta área.'));
    for (const b of boards) {
      const row = el('label', 'check bp-row');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.value = b.id;
      cb.checked = selected.has(String(b.id));
      row.append(cb, el('span', 'bp-name', b.name));
      row.dataset.name = b.name.toLowerCase();
      list.append(row);
    }
  } catch (e) {
    if (seq === boardLoadSeq) list.replaceChildren(el('p', 'muted', `Erro ao carregar quadros: ${e}`));
  }
}

$('#workspace').addEventListener('change', (e) => loadBoards(e.target.value, []));
$('#board-filter').addEventListener('input', (e) => {
  const q = e.target.value.trim().toLowerCase();
  for (const row of $('#board-list').querySelectorAll('.bp-row')) row.hidden = q && !row.dataset.name.includes(q);
});
$('#bp-all').addEventListener('click', () => {
  for (const cb of $('#board-list').querySelectorAll('.bp-row:not([hidden]) input')) cb.checked = true;
});
$('#bp-none').addEventListener('click', () => {
  for (const cb of $('#board-list').querySelectorAll('input')) cb.checked = false;
});

function setMsg(text, isErr = false) {
  const m = $('#settings-msg');
  m.textContent = text;
  m.classList.toggle('err', isErr);
}

$('#settings-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const token = $('#token').value.trim();
  const tokenChanged = token.length > 0;

  try {
    if (tokenChanged) {
      viewUserId = null; // outro token pode ser outra pessoa (e outra conta)
      users = null;
      store.set('users', null);
      await invoke('save_token', { token });
      setMsg('Testando token…');
      const me = await gql('query { me { name } }');
      setMsg(`Conectado como ${me.me.name}`);
    } else if (!(await invoke('has_token'))) {
      setMsg('Cole o token para continuar.', true);
      return;
    }

    settings.interval = Number($('#interval').value);
    settings.showDone = $('#show-done').checked;
    const unassignedChanged = settings.showUnassigned !== $('#show-unassigned').checked;
    settings.showUnassigned = $('#show-unassigned').checked;
    const scopeBefore = boardScope();
    const ws = $('#workspace').value;
    settings.workspaceId = ws || null;
    settings.boardIds = ws ? [...$('#board-list').querySelectorAll('input:checked')].map((cb) => cb.value) : [];
    const scopeChanged = boardScope() !== scopeBefore;
    store.set('settings', settings);

    const wantAuto = $('#autostart').checked;
    try {
      const isAuto = await invoke('plugin:autostart|is_enabled');
      if (wantAuto !== isAuto) await invoke(wantAuto ? 'plugin:autostart|enable' : 'plugin:autostart|disable');
    } catch (e) { console.error(e); }

    schedule();
    showList();
    // ligar "sem responsável" exige buscar itens que não vieram antes
    if (scopeChanged) {
      // escopo novo: descarta a lista antiga em vez de mostrar itens de quadros fora da seleção
      cache = null;
      viewUserId = null; // a pessoa escolhida pode não estar nos quadros novos
      store.set('cache', null);
      render();
    }
    if (tokenChanged || !cache || scopeChanged || (unassignedChanged && settings.showUnassigned)) refresh();
  } catch (err) {
    setMsg(String(err), true);
    if (tokenChanged) await invoke('clear_token').catch(() => {});
  }
});

$('#btn-cancel').addEventListener('click', showList);

$('#btn-clear').addEventListener('click', async () => {
  await invoke('clear_token');
  cache = null;
  viewUserId = null;
  store.set('cache', null);
  showSettings('Token removido.');
});

// ---------------------------------------------------------------- janela

$('#btn-refresh').addEventListener('click', refresh);
$('#btn-settings').addEventListener('click', () => {
  if ($('#view-settings').hidden) showSettings(); else showList();
});
$('#btn-hide').addEventListener('click', () => appWindow.hide());
$('#btn-pin').addEventListener('click', () => {
  settings.onTop = !settings.onTop;
  store.set('settings', settings);
  applyPin();
});
$('#grip').addEventListener('mousedown', (e) => {
  e.preventDefault();
  appWindow.startResizeDragging('SouthEast');
});
$('#items').addEventListener('scroll', closePicker, true);
$('#view-list').addEventListener('scroll', closePicker);

document.addEventListener('visibilitychange', () => {
  // voltou a aparecer depois de muito tempo oculto → atualiza
  if (!document.hidden && cache && Date.now() - cache.at > settings.interval * 60 * 1000) refresh();
});

listen('refresh', refresh);

// status alterado na janela de detalhes → reflete na lista
listen('item-changed', ({ payload }) => {
  const item = cache?.items.find((i) => i.id === payload.id);
  if (!item) return;
  if (payload.status != null) {
    const labels = cache.labels?.[`${item.boardId}:${item.statusCol}`];
    Object.assign(item, { status: payload.status, color: payload.color || item.color, done: isDoneStatus(labels, payload.status) });
  }
  if (payload.people) applyPeople(item, payload.people);
  saveCache();
  render();
});

// ---------------------------------------------------------------- início

(async function init() {
  applyPin();
  render();
  setFooter();
  if (!(await invoke('has_token'))) {
    showSettings('Configure o token para começar.');
    return;
  }
  schedule();
  refresh();
  loadUsers().then(render).catch(() => {}); // fotos e nomes para o filtro por pessoa, em segundo plano
})();

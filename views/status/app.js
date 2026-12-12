/**
 * Coo 桥控制台 v1.3.15
 *
 * 视觉与组件原语与 Cortico WebUI 同源（桌面与手机共用同一套组件流式自适应）。
 * 所有后端通信走 window.AstrBotPluginView（apiGet / apiPost / subscribeSSE）。
 */
const bridge = window.AstrBotPluginView;
const $ = (id) => document.getElementById(id);

const PANELS = {
  status: {
    title: '概览',
    desc: '查看两端通信、实例接入范围与最近活动。',
  },
  instances: {
    title: '实例接入',
    desc: '选择一个机器人，管理接入范围、会话屏蔽与桌面权限。',
  },
  records: {
    title: '消息记录',
    desc: '查看桥接消息、已知会话和工具回执。',
  },
  connection: {
    title: '连接与令牌',
    desc: '管理 Coo 与 AstrBot 之间的监听端口和访问令牌。',
  },
  images: {
    title: '图片',
    desc: '选择原图直传、视觉转述或关闭图片处理。',
  },
  voice: {
    title: '语音',
    desc: '配置语音转写和语音回复。',
  },
  tools: {
    title: '工具',
    desc: '选择 Coo 可以调用的 AstrBot 插件工具。',
  },
  components: {
    title: '消息组件',
    desc: '配置 Coo 能读取的字段、目录和每批附件。',
  },
};

const sharedPanels = ['images', 'voice', 'tools', 'components'];

const RISK = {
  read: { label: '读', next: 'write', why: '只查询，不改变状态（点击切换类别）' },
  write: { label: '写', next: 'exec', why: '会发消息、互动或改状态（点击切换类别）' },
  exec: { label: '执行', next: 'read', why: '高权限或执行代码（点击切换类别）' },
};

const ADAPTER_NAMES = {
  aiocqhttp: 'QQ',
  qq: 'QQ',
  discord: 'Discord',
  wecom_ai_bot: '企业微信',
  weixin_oc: '个人微信',
  telegram: 'Telegram',
  lark: '飞书',
  dingtalk: '钉钉',
};

const state = {
  panel: 'status',
  status: null,
  rows: [],
  errors: [],
  unreadErrors: 0,
  msgFilter: 'all',
  msgInstance: '',
  msgQuery: '',
  lockedUmo: '',
  toolLog: [],
  convs: [],
  refusals: { origin: 0, query: 0, token: 0, version: 0 },

  // 实例数据
  instanceData: null,
  instanceTab: 'access',
  requestedInstance: '',

  // 工具与风险（即点即存）
  tools: [],
  declaredRisks: {},
  expectedRiskEntries: [],
  wildcard: false,
  baseAutoReviewed: false,
  explicitPicked: new Set(),
  query: '',
  risk: 'all',
  onlySel: false,
  collapsed: new Set(),
  used: new Set(),
  toolsLoaded: false,
  armClear: false,
  armTimer: 0,

  // 连接与媒体基准
  connBaseline: null,
  imageBaseline: null,
  tokenBusy: false,
  tokenArm: { action: '', timer: 0 },
};

/* ---------------- 主题同步 ---------------- */

const darkMedia =
  typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null;
let hostTheme = false;
let paintedTheme = document.documentElement.dataset.theme || '';

function paintTheme(theme) {
  if (theme !== 'dark' && theme !== 'light') return;
  const root = document.documentElement;
  paintedTheme = theme;
  if (root.dataset.theme !== theme) root.dataset.theme = theme;
}

function syncTheme() {
  if (hostTheme) return;
  let wanted = '';
  try {
    wanted = new URLSearchParams(location.search).get('theme') || '';
  } catch {}
  if (wanted === 'dark' || wanted === 'light') {
    paintTheme(wanted);
    return;
  }
  paintTheme(darkMedia && darkMedia.matches ? 'dark' : 'light');
}

function initTheme() {
  syncTheme();
  if (darkMedia && typeof darkMedia.addEventListener === 'function') {
    darkMedia.addEventListener('change', syncTheme);
  }
  if (typeof MutationObserver === 'function') {
    const root = document.documentElement;
    new MutationObserver(() => {
      if ((root.dataset.theme || '') !== paintedTheme) hostTheme = true;
    }).observe(root, { attributes: true, attributeFilter: ['data-theme'] });
  }
}

async function adoptHostTheme() {
  if (!bridge || typeof bridge.getTheme !== 'function') return;
  try {
    const forced = new URLSearchParams(location.search).get('theme');
    if (forced === 'dark' || forced === 'light') return;
  } catch {}
  try {
    const theme = await bridge.getTheme();
    if (theme === 'dark' || theme === 'light') {
      hostTheme = true;
      paintTheme(theme);
    }
  } catch {}
}

/* ---------------- 通用辅助 ---------------- */

function toast(msg, isErr = false) {
  const node = $('toast');
  if (!node) return;
  node.textContent = String(msg || '');
  node.className = 'toast show' + (isErr ? ' err' : '');
  clearTimeout(node._t);
  node._t = setTimeout(() => {
    node.className = 'toast';
  }, 2500);
}

function unwrap(v) {
  if (v && typeof v === 'object') {
    if (v.error) throw new Error(v.error);
    if (v.status === 'error') throw new Error(v.message || '请求失败');
    if (v.status === 'ok' && 'data' in v) return v.data;
  }
  return v;
}

async function apiGet(path) {
  return unwrap(await bridge.apiGet(path));
}

async function apiPost(path, body = {}) {
  return unwrap(await bridge.apiPost(path, body));
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function copyText(text) {
  const val = String(text || '');
  if (!val) return false;
  try {
    await navigator.clipboard.writeText(val);
    return true;
  } catch {}
  try {
    const area = document.createElement('textarea');
    area.value = val;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

function ago(sec) {
  if (sec === undefined || sec === null || sec < 0) return '—';
  if (sec < 60) return `${sec} 秒前`;
  if (sec < 3600) return `${Math.floor(sec / 60)} 分钟前`;
  return `${Math.floor(sec / 3600)} 小时前`;
}

function dur(sec) {
  if (!sec || sec < 0) return '';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h > 0) return `已运行 ${h} 小时 ${m} 分`;
  if (m > 0) return `已运行 ${m} 分`;
  return `已运行 ${Math.floor(sec)} 秒`;
}

function clock(ts) {
  const text = String(ts || '');
  if (text.length >= 19) {
    const d = new Date(text);
    if (!Number.isNaN(d.getTime())) return d.toTimeString().slice(0, 8);
    return text.slice(11, 19);
  }
  return '--:--:--';
}

function lampClass(s) {
  if (!s) return '';
  if (s.connected) return 'on';
  return s.listening ? 'idle' : 'off';
}

function adapterLabel(route) {
  if (!route) return 'AstrBot';
  return ADAPTER_NAMES[route.adapterType] || ADAPTER_NAMES[route.channel] || route.adapterType || route.channel || 'AstrBot';
}

function instanceStatusText(row) {
  if (row.astrbotEnabled === false) return '宿主已停用';
  if (row.replySupported === false) return '不支持原会话回复';
  const enabled = row.policy ? row.policy.enabled : row.enabled;
  const mode = row.policy ? row.policy.mode : row.mode;
  if (!enabled) return '待接入';
  if (row.scope) return row.scope.ready ? '范围已就绪' : '待配置';
  return mode === 'full' ? '群聊与私聊' : '仅管理员私聊';
}

function friendlyConvLabel(umo, fallbackConv = '', fallbackName = '') {
  if (fallbackName) return fallbackName;
  if (umo) {
    const hit = (state.convs || []).find((c) => c.umo === umo);
    if (hit && hit.name) return hit.name;
    const parts = String(umo).split(':');
    if (parts.length >= 3) {
      return `${parts[1] === 'GroupMessage' ? '群' : '私聊'} ${parts.slice(2).join(':')}`;
    }
  }
  if (fallbackConv) {
    return String(fallbackConv).replace(/^group:/, '群 ').replace(/^private:/, '私聊 ');
  }
  return '会话';
}

function marked(text, needle) {
  const raw = String(text ?? '');
  const q = String(needle || '').trim();
  if (!q) return [document.createTextNode(raw)];
  const lower = raw.toLowerCase();
  const key = q.toLowerCase();
  const out = [];
  let at = 0;
  while (at < raw.length) {
    const hit = lower.indexOf(key, at);
    if (hit < 0) break;
    if (hit > at) out.push(document.createTextNode(raw.slice(at, hit)));
    out.push(el('mark', null, raw.slice(hit, hit + key.length)));
    at = hit + key.length;
  }
  if (at < raw.length) out.push(document.createTextNode(raw.slice(at)));
  return out.length ? out : [document.createTextNode(raw)];
}

/* ---------------- 页面导航 ---------------- */

function setPanel(name) {
  const meta = PANELS[name];
  if (!meta) return;
  if (state.armClear && name !== 'tools') disarmClear();
  state.panel = name;

  document.querySelectorAll('.navitem').forEach((btn) => {
    const on = btn.hasAttribute('data-shared-nav')
      ? sharedPanels.includes(name)
      : btn.dataset.panel === name;
    btn.classList.toggle('active', on);
    if (on) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });

  for (const key of Object.keys(PANELS)) {
    const panel = $(`panel-${key}`);
    if (panel) panel.hidden = key !== name;
  }

  $('btnRestart').hidden = name !== 'connection';
  $('btnReset').hidden = name !== 'records';
  $('actionsTools').hidden = name !== 'tools';
  if (name !== 'connection') clearOnceToken();

  const shared = sharedPanels.includes(name);
  $('sharedTabs').hidden = !shared;
  for (const tab of $('sharedTabs').querySelectorAll('[data-open-panel]')) {
    if (tab.dataset.openPanel === name) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }

  $('pageTitle').textContent = shared ? '共享能力' : meta.title;
  $('pageDesc').textContent = shared ? '管理已接入实例共用的图片、语音、插件工具与消息组件。' : meta.desc;
  $('scroll').scrollTop = 0;

  if (name === 'records') {
    state.unreadErrors = 0;
    $('railErrDot').hidden = true;
    renderRows();
    renderConvs();
    renderToolLog();
  } else if (name === 'status') {
    void refresh().catch(() => {});
  } else if (name === 'instances') {
    void loadInstances();
  } else if (name === 'connection') {
    void loadConnectionSettings();
  } else if (name === 'images') {
    void loadImageSettings();
  } else if (name === 'voice') {
    loadVoice().catch((e) => toast('读取语音设置失败：' + (e.message || e), true));
  } else if (name === 'tools') {
    if (!state.toolsLoaded) {
      loadTools().catch((e) => toast('读取工具失败：' + (e.message || e), true));
    } else {
      renderTools();
    }
  } else if (name === 'components') {
    void loadComponentSettings();
  }
}

/* ---------------- 概览与全局状态 ---------------- */

function wsUrlOfStatus(s) {
  const host = s?.host || '127.0.0.1';
  const port = s?.port || 17999;
  if (host === '0.0.0.0' || host === '::') return '';
  return `ws://${host.includes(':') ? `[${host}]` : host}:${port}`;
}

function review(title, description, action = '确认应用') {
  const dialog = $('review');
  if (dialog.open) return Promise.resolve(false);
  $('reviewTitle').textContent = title;
  $('reviewCopy').textContent = description;
  $('reviewApply').textContent = action;
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'apply'), { once: true }));
}

function scopeText(r) {
  const x = r.scope;
  if (!x || !r.enabled) return instanceStatusText(r);
  return `私聊 · ${x.private}　群聊 · ${x.group}${x.excluded ? `　屏蔽 ${x.excluded} 项` : ''}`;
}

function drawLink(s, routes) {
  const h = s.health || {};
  const ready = routes.filter(r => r.scope?.ready !== false).length;
  const pending = routes.find(r => r.scope?.ready === false);
  const nodes = [['AstrBot', h.core, true], ['Coo 桥', s.version, s.listening], ['Coo World', s.connected ? h.world : '', s.connected]];
  $('linkPath').replaceChildren(...nodes.map(([label, version, ok]) => {
    const node = el('div', `link-node ${ok ? 'active' : ''}`);
    node.append(el('i', 'lamp ' + (ok ? 'on' : 'idle')), el('b', '', label), el('small', 'mono', version || (ok ? '在线' : '等待中')));
    return node;
  }));
  $('bridgeMode').textContent = `${ready} / ${routes.length} 个已启用实例有接入范围 · ${h.service ? '插件服务已注册' : '独立运行'}${h.pending ? ` · ${h.pending} 条等待回执` : ''}`;
  let action, note;
  if (!s.listening) { note = s.listenError ? '监听失败，检查地址和端口' : '第一步 · 开启桥接监听'; action = 'connection'; }
  else if (!routes.length) { note = '选择要接入的机器人实例'; action = 'instances'; }
  else if (!s.connected) { note = '在 Coo 的 AstrBot 扩展中填写连接地址并启用'; action = 'connection'; }
  else if (pending) { note = `${pending.name || adapterLabel(pending)} · ${pending.scope.hint || '暂无可接入的会话'}`; action = 'instances'; }
  else if (h.world && h.world !== s.version) { note = '两端版本不同，建议核对配套版本'; action = 'connection'; }
  const next = $('nextStep');
  next.hidden = !note;
  next.textContent = note ? `${note}　→` : '';
  next.onclick = () => { if (action === 'instances' && pending) state.requestedInstance = pending.id; setPanel(action); };
}

function openRecords(filter, umo = '') {
  state.msgInstance = state.msgQuery = $('recordInstance').value = $('msgSearch').value = '';
  state.lockedUmo = umo;
  setPanel('records');
  $('msgFilters').querySelector(`[data-msg="${filter}"]`)?.click();
}

function rowKind(r) {
  if (r.deliveryState === 'unknown') return 'unknown';
  if (r.dir === 'error') return 'err';
  return r.dir === 'skip' ? 'skip' : r.dir === 'out' ? 'out' : 'in';
}

function drawActivity() {
  const stats = state.status?.stats || {};
  $('mPushed').textContent = stats.accepted || 0;
  $('mSent').textContent = stats.sent || 0;
  $('mFailed').textContent = stats.failed || 0;
  $('mSkipped').textContent = stats.skipped || 0;
  $('mUnknown').textContent = (stats.send_unknown || 0) + (stats.delivery_unknown || 0);
  for (const id of ['mFailed','mUnknown']) $(id).classList.toggle('attention', Number($(id).textContent) > 0);
  const rows = state.rows.slice(0, 5);
  const host = $('activityRows');
  host.replaceChildren(...rows.map(r => {
    const kind = rowKind(r);
    const label = {unknown:'结果未知', err:'发送失败', out:'已发出', skip:'未接管', in:r.notice ? '通知' : r.deliveryState === 'accepted' ? '已接管' : '收到'}[kind];
    const b = el('button', `activity-row ${kind}`);
    b.type = 'button';
    const route = state.status?.platformRoutes?.find(x => x.id === r.umo?.split(':')[0]);
    const ms = r.totalMs ?? r.ackMs ?? r.dispatchMs;
    b.append(el('span','mono',clock(r.ts)), el('span','',route?.name || adapterLabel(route)), el('b','',label),el('span','mono',ms == null ? '—' : `${ms} ms`));
    b.onclick = () => openRecords('all', r.umo);
    return b;
  }));
  if (!rows.length) host.append(el('p','activity-empty','还没有消息记录。首次收发后，这里会显示接管与回复结果。'));
}

function applyStatus(s) {
  s = { ...(state.status || {}), ...s };
  state.status = s;

  const routes = (s.platformRoutes || []).filter((r) => r.enabled);
  drawLink(s, routes);

  // 仅当实例列表确实变化时才重建下拉与概览卡片，避免无意义重绘
  const reported = s.platformRoutes || [];
  const routesSig = JSON.stringify(reported);
  if (routesSig !== state.lastRoutesSig) {
    state.lastRoutesSig = routesSig;
    const recordInstance = $('recordInstance');
    recordInstance.replaceChildren(
      new Option('全部实例', ''),
      ...reported.map((item) => new Option(`${item.name || item.id} · ${adapterLabel(item)}`, item.id))
    );
    recordInstance.value = reported.some((r) => r.id === state.msgInstance) ? state.msgInstance : '';
    state.msgInstance = recordInstance.value;

    const directory = $('platformInstances');
    directory.replaceChildren(
      ...reported.map((route) => {
        const card = el('button', 'platform-card');
        card.type = 'button';
        const name = el('span', 'platform-card-name', route.name || route.id);
        const status = el('span', 'platform-card-status', instanceStatusText(route));
        status.classList.toggle('is-enabled', Boolean(route.enabled && route.scope?.ready !== false));
        card.classList.toggle('pending', route.enabled && route.scope?.ready === false);
        const info = el('span', 'platform-card-info', `${adapterLabel(route)}${route.replyTextOnly ? ' · 仅文字回复' : ''}`);
        card.addEventListener('click', () => {
          state.requestedInstance = route.id;
          setPanel('instances');
        });
        card.append(name, status, info);
        if (route.enabled && route.scope) card.append(el('span','platform-card-info',scopeText(route)));
        return card;
      })
    );
    if (!directory.hasChildNodes()) directory.textContent = '暂无 AstrBot 机器人实例';
  }

  if ($('toolSafeHint')) $('toolSafeHint').hidden = s.mode === 'full';

  const cls = lampClass(s);
  $('railLamp').className = 'lamp ' + cls;
  $('heroLamp').className = 'lamp big ' + cls;
  $('railDot').hidden = !s.connected;
  $('railDot').className = 'navdot ' + cls;

  $('connText').textContent = s.connected
    ? 'Coo 已连接'
    : s.listening
      ? '等待 Coo 连接'
      : s.listenError
        ? '监听失败'
        : '监听未开启';
  $('railState').textContent = s.connected
    ? '已连接'
    : s.listening
      ? '等待连接'
      : s.listenError
        ? '监听失败'
        : '未监听';

  const versionBadge = $('versionBadge');
  if (versionBadge) {
    versionBadge.textContent = s.version ? 'v' + s.version : 'v1.3.15';
  }

  const headState = $('headState');
  if (headState) {
    headState.className = 'headerstate ' + (s.connected ? 'on' : s.listening ? 'idle' : 'off');
    const label = headState.querySelector('span');
    if (label) {
      label.textContent = s.connected ? '已连接' : s.listening ? '等待连接' : '未连接';
    }
  }

  const wsText = wsUrlOfStatus(s);
  $('railAddr').textContent = wsText || '跨机连接设置 →';
  $('headWsCopy').textContent = wsText || '跨机连接设置';
  $('overviewCopyWs').hidden = !wsText;

  const parts = [];
  if (s.connected) {
    if (s.health?.protocol) parts.push(`协议 v${s.health.protocol}`);
    parts.push(s.connectedFor ? `已连 ${Math.floor(s.connectedFor / 60) || '<1'} 分钟` : '刚刚连上');
    if (s.lastFrameAgo >= 0) parts.push(`最近通信 ${ago(s.lastFrameAgo)}`);
  } else if (s.listening) {
    parts.push(`${s.host || '127.0.0.1'}:${s.port || 17999}`);
    if (s.uptime) parts.push(dur(s.uptime));
  } else if (s.listenError) {
    parts.push(`监听失败：${s.listenError}`);
  } else {
    parts.push('前往「连接与令牌」开启桥接监听。');
  }
  $('connSub').textContent = parts.join(' · ');

  $('mTools').textContent = s.toolCount || 0;
  if (!state.toolsLoaded) {
    $('railTools').textContent = s.toolCount ? String(s.toolCount) : '—';
  }

  // 令牌摘要
  const tokenSet = Boolean(s.tokenSet);
  const loopback = Boolean(s.loopback);
  const tokenNode = $('kToken');
  if (tokenNode) {
    tokenNode.textContent = tokenSet ? '已设置 · 点击复制' : loopback ? '本机免密' : '未设置';
  }
  const tokenNote = $('kTokenNote');
  if (tokenNote) {
    const noteText = tokenSet
      ? '握手校验 Authorization: Bearer'
      : loopback
        ? '本机回环免密可用；生成后可跨机连接'
        : '非回环监听必须生成 token';
    if (tokenNote.textContent !== noteText) tokenNote.textContent = noteText;
  }

  const listen = $('kListen');
  if (listen) listen.textContent = `${s.host || '—'}:${s.port || '—'}`;
  const listenNote = $('kListenNote');
  if (listenNote) {
    listenNote.textContent = s.connected
      ? 'Cortico 已连接'
      : s.listening
        ? '等待连接'
        : s.listenError || '未监听';
  }

  state.refusals = {
    origin: s.originRefused || 0,
    query: s.queryTokenRefused || 0,
    token: s.badTokenRefused || 0,
    version: s.versionRefused || 0,
  };
  renderRefusals();

  if (Array.isArray(s.recent)) {
    state.rows = s.recent.slice().reverse();
  }
  drawActivity();
  if (Array.isArray(s.toolLog)) state.toolLog = s.toolLog;
  if (Array.isArray(s.conversations)) mergeConversations(s.conversations);
  if (state.panel === 'records') {
    renderRows();
    renderConvs();
    renderToolLog();
  }
}

function mergeConversations(incoming) {
  const map = new Map();
  for (const c of state.convs) {
    if (c?.umo) map.set(c.umo, c);
  }
  for (const c of incoming) {
    if (c?.umo) {
      const prev = map.get(c.umo) || {};
      map.set(c.umo, { ...prev, ...c, name: c.name || prev.name || '' });
    }
  }
  state.convs = [...map.values()];
}

async function refresh() {
  const s = await apiGet('status');
  applyStatus(s);
}

/* ---------------- 实例接入（Cortico 主从组件 + 单击即存） ---------------- */

const instQueues = new Map();

function selectedInstance() {
  const id = $('instancePick').value;
  return state.instanceData?.instances?.find((row) => row.id === id) || null;
}

function isUmoExcluded(umo) {
  if (!umo || !umo.includes(':')) return false;
  const instId = umo.split(':', 1)[0];
  const row = state.instanceData?.instances?.find((r) => r.id === instId);
  return Boolean(row?.policy?.exclude_umos?.includes(umo));
}

function saveInstancePatch(instId, patch, feedbackText = '已保存并同步') {
  const prev = instQueues.get(instId) || Promise.resolve();
  const next = prev.catch(() => {}).then(() => _commitInstancePatch(instId, patch, feedbackText));
  instQueues.set(instId, next);
  return next;
}

async function _commitInstancePatch(instId, patch, feedbackText) {
  if (!state.instanceData) await loadInstances();
  const row = state.instanceData?.instances?.find((r) => r.id === instId);
  if (!row) return false;

  const before = row.policy;
  const nextPolicy = { ...before, ...patch };
  const changed = Object.keys(patch).filter(k => JSON.stringify(before[k]) !== JSON.stringify(nextPolicy[k]));
  if (!changed.length) return true;
  const impacts = [];
  const scope = p => p.mode === 'safe' ? '仅主人或管理员私聊' : p.follow_astrbot ? '群聊和私聊跟随 AstrBot'
    : `${p.group_scope === 'all' ? '全部群聊' : `群名单 ${p.group_allow?.length || 0} 项`}，私聊${({owner:'仅主人',off:'关闭',allowlist:`名单 ${p.private_allow?.length || 0} 项`,all:'全部放行'})[p.private_mode || 'owner']}`;
  if (nextPolicy.enabled && (!before.enabled || changed.some(k => ['mode','follow_astrbot','group_scope','group_allow','private_mode','private_allow'].includes(k)))) {
    impacts.push(`${before.enabled ? scope(before) : '未接入'} → ${scope(nextPolicy)}`, '放行的消息与桌面共用 Coo 主对话。');
  }
  if (changed.some(k => ['auto_admin','owner_id'].includes(k))) impacts.push(nextPolicy.auto_admin ? '将沿用 AstrBot 管理员身份。' : '将使用指定主人，变更时可能需要重新绑定私聊。');
  if (changed.includes('desktop_tools') && nextPolicy.desktop_tools) impacts.push('桌面对话将可借用此实例的管理员身份调用工具。');
  if (changed.includes('desktop_targets') && nextPolicy.desktop_targets.some(t => !before.desktop_targets?.includes(t))) impacts.push('桌面将可以主动发往新选择的会话。');
  if (changed.includes('exclude_umos') && before.exclude_umos?.some(t => !nextPolicy.exclude_umos.includes(t))) impacts.push('将解除所选会话的屏蔽，符合接入范围的消息可再次进入 Coo 主对话。');
  const confirmPreempt = {};
  for (const [key, label] of [['private','私聊'],['group','群聊']]) {
    if (nextPolicy[`${key}_trigger`] === 'preempt' && (key === 'private' || nextPolicy.mode === 'full') &&
        (changed.includes(`${key}_trigger`) || impacts.length)) {
      impacts.push(`${label}抢占可能打断桌面尚未输出的回复。`);
      confirmPreempt[key] = true;
    }
  }
  const confirmed = !impacts.length || await review(`更新 ${row.name || row.id}`, impacts.join('\n'));
  if (!confirmed) { drawInstance(); return false; }

  try {
    const saved = await apiPost('instances', {
      instance: row.id,
      version: row.version,
      policy: nextPolicy,
      confirmed, confirmPreempt,
    });
    applyInstanceData(saved, $('instancePick').value || row.id);
    if (state.panel === 'instances') {
      $('instanceFeedback').textContent = saved.synced ? `${feedbackText}。` : `${feedbackText}（等待 Coo 连接后同步）。`;
    } else {
      toast(feedbackText);
    }
    void refresh().catch(() => {});
    return true;
  } catch (err) {
    const msg = err.message || String(err);
    if (state.panel === 'instances') $('instanceFeedback').textContent = `保存失败 · ${msg}`;
    toast(`保存失败：${msg}`, true);
    await loadInstances();
    return false;
  }
}

function showInstanceTab(tab) {
  state.instanceTab = tab;
  for (const btn of $('instanceTabs').querySelectorAll('[data-instance-tab]')) {
    const active = btn.dataset.instanceTab === tab;
    if (active) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
    const pane = $('instance-pane-' + btn.dataset.instanceTab);
    if (pane) pane.hidden = !active;
  }
}

function drawInstanceDirectory() {
  const rows = state.instanceData?.instances ?? [];
  const selected = selectedInstance();
  $('instanceCount').textContent = `${rows.length} 个实例`;
  $('instanceDirectory').replaceChildren(
    ...rows.map((row) => {
      const item = el('button', 'instance-directory-item');
      item.type = 'button';
      if (row.id === selected?.id) item.setAttribute('aria-current', 'true');
      const copy = el('span', 'instance-directory-copy');
      copy.append(
        el('strong', '', row.name || row.id),
        el('small', '', adapterLabel(row) + (row.name && row.name !== row.id ? ` · ${row.id}` : ''))
      );
      const on = Boolean(row.enabled && row.scope?.ready !== false);
      item.append(copy, el('span', 'instance-state-dot' + (on ? ' on' : ''), instanceStatusText(row)));
      item.addEventListener('click', () => {
        $('instancePick').value = row.id;
        $('instanceFeedback').textContent = '';
        showInstanceTab('access');
        drawInstance();
      });
      return item;
    })
  );
}

function collectInstanceSessions(row) {
  const seen = new Map();
  for (const c of state.convs || []) {
    if (c.umo?.startsWith(`${row.id}:`)) {
      seen.set(c.umo, {
        umo: c.umo,
        label: friendlyConvLabel(c.umo, c.key, c.name),
      });
    }
  }
  for (const s of row.sessions || []) {
    if (s.umo && !seen.has(s.umo)) {
      seen.set(s.umo, {
        umo: s.umo,
        label: friendlyConvLabel(s.umo),
      });
    }
  }
  for (const umo of row.policy?.exclude_umos || []) {
    if (umo && !seen.has(umo)) {
      seen.set(umo, {
        umo,
        label: friendlyConvLabel(umo),
      });
    }
  }
  return [...seen.values()];
}

function drawInstance() {
  const row = selectedInstance();
  $('instanceForm').hidden = !row;
  drawInstanceDirectory();
  if (!row) return;

  const p = row.policy || {};
  $('effectiveScope').textContent = [scopeText(row),row.scope?.hint].filter(Boolean).join(' · ');
  $('checkResult').replaceChildren();
  const platform = adapterLabel(row);
  $('instanceMark').textContent = platform === 'QQ' ? 'QQ' : platform.slice(0, 2).toUpperCase();
  $('instanceTitle').textContent = row.name || row.id;
  $('instanceMeta').textContent = [
    platform,
    row.name && row.id !== row.name ? row.id : '',
    instanceStatusText(row),
  ]
    .filter(Boolean)
    .join(' · ');

  $('instEnabled').checked = Boolean(p.enabled);
  $('instEnabled').disabled = row.capabilities?.reply === false;

  const capNote =
    row.capabilities?.reply === false
      ? '此实例使用了固定 Webhook 推送，无法按原会话安全回包。'
      : row.capabilities?.replyTextOnly
        ? '此实例当前仅支持原会话纯文字回复。'
        : '';
  $('instanceCapabilities').textContent = capNote;
  $('instanceCapabilities').hidden = !capNote;

  // 页签显隐：开启完整模式时展示桌面权限；未启用跟随 AstrBot 时展示自定义页签
  const isFull = p.mode === 'full';
  const isCustomScope = isFull && p.follow_astrbot !== true;
  const isLegacyAllGroups = isCustomScope && p.group_scope === 'all';
  const scopeVal = !isFull ? 'safe' : isCustomScope ? 'custom' : 'follow';

  const tabs = $('instanceTabs');
  tabs.hidden = !p.enabled;
  for (const btn of tabs.querySelectorAll('[data-instance-tab]')) {
    const t = btn.dataset.instanceTab;
    if (t === 'desktop') btn.hidden = !(p.enabled && isFull);
    else if (t === 'custom') btn.hidden = !(p.enabled && isCustomScope);
    else btn.hidden = false;
  }
  if (
    (state.instanceTab === 'desktop' && !(p.enabled && isFull)) ||
    (state.instanceTab === 'custom' && !(p.enabled && isCustomScope))
  ) {
    state.instanceTab = 'access';
  }
  showInstanceTab(state.instanceTab);

  // 对话范围
  for (const btn of $('instScopeSeg').querySelectorAll('[data-scope-val]')) {
    btn.classList.toggle('on', btn.dataset.scopeVal === scopeVal);
  }
  $('instanceModeHint').textContent =
    scopeVal === 'safe'
      ? '仅响应管理员本人的私聊消息，不暴露扩展工具。'
      : scopeVal === 'follow'
        ? '直接沿用 AstrBot 的会话白名单与群名，管理员可在私聊跨群传话或查记录。'
        : isLegacyAllGroups
          ? '当前为旧版「全部群聊放行」配置（未开启跟随 AstrBot）；建议改用「群聊与私聊」或在「自定义白名单」中显式管理。'
          : '仅响应「自定义白名单」页签中所列的群聊，未列出的群不会接入。';

  // 管理员识别
  const autoAdmin = p.auto_admin !== false;
  $('instAutoAdmin').checked = autoAdmin;
  $('instManualOwnerRow').hidden = autoAdmin;
  $('instOwnerId').value = p.owner_id || '';
  const admins = state.instanceData?.admins || [];
  $('instanceOwnerOptions').replaceChildren(...admins.map((a) => new Option(a, a)));
  const resolvedOwner = row.resolvedOwnerId || p.owner_id || admins[0] || '';
  $('instanceAdminHint').textContent = autoAdmin
    ? resolvedOwner
      ? `已同步 AstrBot 管理员 ${resolvedOwner}，免手动绑定。`
      : '将自动沿用 AstrBot 配置的管理员名单（当前宿主尚未填写 admins_id）。'
    : row.ownerUmo
      ? `已绑定指定主人 ${p.owner_id}。`
      : '请填写指定主人的平台用户 ID，首条私聊自动记录会话。';

  // 会话屏蔽筹码（完整模式下展示）
  $('instMuteRow').hidden = !(p.enabled && isFull);
  const sessions = collectInstanceSessions(row);
  $('checkSession').replaceChildren(...sessions.map(s => new Option(s.label,s.umo)));
  $('runCheck').disabled = !sessions.length;
  if (!sessions.length) $('checkSession').add(new Option('暂无已知会话',''));
  const muteBox = $('instMuteChips');
  muteBox.textContent = '';
  if (!sessions.length) {
    muteBox.appendChild(el('span', 'muted', '暂未观察到活跃会话；收到群消息后可在此一键屏蔽。'));
  } else {
    const excluded = new Set(p.exclude_umos || []);
    for (const item of sessions) {
      const muted = excluded.has(item.umo);
      const chip = el(
        'button',
        'chip' + (muted ? ' muted-conv' : ''),
        muted ? `${item.label} · 已屏蔽` : item.label
      );
      chip.type = 'button';
      chip.title = `${muted ? '点击恢复' : '点击对 Coo 屏蔽'} (${item.umo})`;
      chip.addEventListener('click', () => {
        const nextSet = new Set(row.policy?.exclude_umos || []);
        if (nextSet.has(item.umo)) nextSet.delete(item.umo);
        else nextSet.add(item.umo);
        void saveInstancePatch(
          row.id,
          { exclude_umos: [...nextSet] },
          muted ? `已恢复「${item.label}」` : `已对 Coo 屏蔽「${item.label}」`
        );
      });
      muteBox.appendChild(chip);
    }
  }

  // 连续消息投递
  $('groupTriggerRow').hidden = !isFull;
  for (const [id, value] of [['instTriggerSeg',p.private_trigger],['groupTriggerSeg',p.group_trigger]]) {
    for (const btn of $(id).querySelectorAll('[data-trig-val]')) {
      const on = btn.dataset.trigVal === (value || 'debounce');
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', String(on));
    }
  }
  $('privateMode').value = p.private_mode || 'owner';
  $('privateListRow').hidden = p.private_mode !== 'allowlist';
  $('privateList').value = (p.private_allow || []).join('\n');

  // 桌面权限页签
  $('instDesktopTools').checked = Boolean(p.desktop_tools);
  $('instDesktopTargetsRow').hidden = row.capabilities?.sessionSend === false;
  const targets = p.desktop_targets || [];
  const targetChips = $('instDesktopTargetChips');
  targetChips.textContent = '';
  for (const umo of targets) {
    const label = friendlyConvLabel(umo);
    const chip = el('button', 'chip removable');
    chip.type = 'button';
    chip.title = umo;
    chip.append(el('span', 'chip-label', label), el('span', 'chip-x', '×'));
    chip.addEventListener('click', () => {
      const nextTargets = (row.policy?.desktop_targets || []).filter((x) => x !== umo);
      void saveInstancePatch(row.id, { desktop_targets: nextTargets }, '已移除桌面发送目标');
    });
    targetChips.appendChild(chip);
  }
  if (!targets.length) {
    targetChips.appendChild(el('span', 'muted', '尚未添加桌面主动发送目标'));
  }

  const picker = $('instDesktopPicker');
  const availableToAdd = sessions.filter((s) => !targets.includes(s.umo));
  picker.replaceChildren(
    new Option(availableToAdd.length ? '从已知会话添加目标…' : '暂无更多可添加会话', ''),
    ...availableToAdd.map((s) => new Option(`${s.label} (${s.umo})`, s.umo))
  );
  picker.disabled = availableToAdd.length === 0;

  // 自定义白名单页签
  const groupScope = p.group_scope === 'all' ? 'all' : 'allowlist';
  const scopeSeg = $('instCustomGroupScopeSeg');
  if (scopeSeg) {
    for (const btn of scopeSeg.querySelectorAll('[data-group-scope]')) {
      btn.classList.toggle('on', btn.dataset.groupScope === groupScope);
    }
  }
  const legacyHint = $('instCustomLegacyHint');
  if (legacyHint) {
    legacyHint.hidden = !isLegacyAllGroups;
    legacyHint.textContent = isLegacyAllGroups
      ? '当前实例处于旧版「全部群聊放行」状态，未列出的活跃群仍会照常接入。如需收敛为指定群，请先填好下方白名单再切为「仅白名单群聊」，或直接改选「群聊与私聊」跟随 AstrBot。'
      : '';
  }
  const privHint = $('instCustomPrivateHint');
  if (privHint) {
    const pm = p.private_mode || 'owner';
    const pmAllowCount = Array.isArray(p.private_allow) ? p.private_allow.length : 0;
    const pmText =
      pm === 'all'
        ? '当前私聊策略：全部私聊放行（private_mode=all，非默认）。'
        : pm === 'allowlist'
          ? `当前私聊策略：仅私聊白名单（private_mode=allowlist，共 ${pmAllowCount} 项，非默认）。`
          : pm === 'off'
            ? '当前私聊策略：已关闭私聊（private_mode=off，非默认）。'
            : '';
    privHint.hidden = !pmText;
    privHint.textContent = pmText;
  }
  const allowDesc = $('instCustomAllowDesc');
  if (allowDesc) {
    allowDesc.textContent = isLegacyAllGroups
      ? '当前为「全部群聊」放行，下方名单暂未生效；编辑名单不会自动切断活跃群，切换为「仅白名单群聊」后生效。'
      : '每行填写一个群号或完整会话标识，失焦自动保存。日常推荐使用「群聊与私聊」直接跟随 AstrBot。';
  }
  $('instCustomAllow').value = (p.group_allow || []).join('\n');
}

function applyInstanceData(data, preferredId) {
  if (!Array.isArray(data?.instances)) return;
  state.instanceData = data;
  const pick = $('instancePick');
  pick.replaceChildren(
    ...data.instances.map(
      (row) =>
        new Option(
          [row.name || row.id, adapterLabel(row), row.name && row.name !== row.id ? row.id : '']
            .filter(Boolean)
            .join(' · '),
          row.id
        )
    )
  );
  if (preferredId && data.instances.some((r) => r.id === preferredId)) {
    pick.value = preferredId;
  }
  drawInstance();
}

async function loadInstances() {
  const prev = state.requestedInstance || $('instancePick')?.value || '';
  state.requestedInstance = '';
  try {
    const data = await apiGet('instances');
    applyInstanceData(data, prev);
    if (state.panel === 'instances' && !data.instances.length) {
      $('instanceFeedback').textContent = '请先在 AstrBot 中配置消息平台实例。';
    }
  } catch (err) {
    if (state.panel === 'instances') {
      $('instanceFeedback').textContent = `读取实例失败 · ${err.message || err}`;
    }
  }
}

function initInstances() {
  $('privateMode').onchange = e => void saveInstancePatch(selectedInstance().id, {private_mode: e.target.value});
  $('privateList').onchange = e => void saveInstancePatch(selectedInstance().id, {private_allow: [...new Set(e.target.value.split(/\r?\n/).map(x=>x.trim()).filter(Boolean))]});
  $('checkSession').onchange = () => $('checkResult').replaceChildren();
  $('runCheck').onclick = async () => {
    const umo = $('checkSession').value;
    if (!umo) return;
    $('runCheck').disabled = true;
    const output = $('checkResult');
    output.textContent = '检查中…';
    try {
      const result = await apiPost('diagnose', {umo});
      if (umo !== $('checkSession').value) return;
      output.replaceChildren(...result.checks.map(c => el('div', c.ok ? 'pass' : 'attention', (c.ok ? '✓ ' : '○ ') + c.label)));
      output.append(el('div','', `投递方式 · ${result.trigger === 'preempt' ? '抢占' : '合批'}`));
    } catch (err) { if (umo === $('checkSession').value) output.textContent = err.message; }
    finally { $('runCheck').disabled = !$('checkSession').value; }
  };
  $('instancePick').addEventListener('change', () => {
    $('instanceFeedback').textContent = '';
    showInstanceTab('access');
    drawInstance();
  });
  $('instanceReload').addEventListener('click', () => {
    $('instanceFeedback').textContent = '';
    void loadInstances();
  });
  for (const btn of $('instanceTabs').querySelectorAll('[data-instance-tab]')) {
    btn.addEventListener('click', () => showInstanceTab(btn.dataset.instanceTab));
  }

  $('instEnabled').addEventListener('change', async (e) => {
    const row = selectedInstance();
    if (!row) return;
    const patch = { enabled: e.target.checked };
    const ok = await saveInstancePatch(
      row.id,
      patch,
      e.target.checked ? '已接入 Coo' : '已停止接入 Coo'
    );
    if (!ok) e.target.checked = Boolean(row.policy?.enabled);
  });

  $('instScopeSeg').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-scope-val]');
    const row = selectedInstance();
    if (!btn || !row) return;
    const val = btn.dataset.scopeVal;
    if (val === 'safe') {
      void saveInstancePatch(row.id, { mode: 'safe' }, '已切换为仅管理员私聊');
    } else if (val === 'follow') {
      void saveInstancePatch(
        row.id,
        {
          mode: 'full',
          follow_astrbot: true,
        },
        '已开启群聊与私聊（跟随 AstrBot）'
      );
    } else if (val === 'custom') {
      state.instanceTab = 'custom';
      const alreadyCustom = row.policy?.mode === 'full' && row.policy?.follow_astrbot !== true;
      if (alreadyCustom) {
        showInstanceTab('custom');
        return;
      }
      const preservedScope = row.policy?.group_scope === 'all' ? 'all' : 'allowlist';
      void saveInstancePatch(
        row.id,
        { mode: 'full', follow_astrbot: false, group_scope: preservedScope },
        preservedScope === 'all' ? '已保留旧版全部群聊范围（自定义模式）' : '已切换为自定义名单模式'
      );
    }
  });

  $('instCustomGroupScopeSeg')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-group-scope]');
    const row = selectedInstance();
    if (!btn || !row) return;
    const nextScope = btn.dataset.groupScope === 'all' ? 'all' : 'allowlist';
    if (row.policy?.group_scope === nextScope && row.policy?.follow_astrbot !== true) return;
    void saveInstancePatch(
      row.id,
      { mode: 'full', follow_astrbot: false, group_scope: nextScope },
      nextScope === 'all' ? '已切换为全部群聊放行' : '已切换为仅白名单群聊'
    );
  });

  $('instAutoAdmin').addEventListener('change', (e) => {
    const row = selectedInstance();
    if (!row) return;
    $('instManualOwnerRow').hidden = e.target.checked;
    if (e.target.checked) {
      void saveInstancePatch(row.id, { auto_admin: true, owner_id: '' }, '已启用自动管理员识别');
    } else {
      void saveInstancePatch(row.id, { auto_admin: false }, '已切换为手动指定主人');
    }
  });

  $('instOwnerId').addEventListener('change', (e) => {
    const row = selectedInstance();
    if (!row) return;
    void saveInstancePatch(
      row.id,
      { auto_admin: false, owner_id: e.target.value.trim() },
      '已更新指定主人账号'
    );
  });

  for (const [id,key] of [['instTriggerSeg','private_trigger'],['groupTriggerSeg','group_trigger']]) $(id).addEventListener('click', (e) => {
    const btn = e.target.closest('[data-trig-val]');
    const row = selectedInstance();
    if (!btn || !row) return;
    const trig = btn.dataset.trigVal;
    void saveInstancePatch(
      row.id,
      { [key]: trig },
      trig === 'preempt' ? '已切换为抢占' : '已切换为合批投递'
    );
  });

  $('instDesktopTools').addEventListener('change', (e) => {
    const row = selectedInstance();
    if (!row) return;
    void saveInstancePatch(
      row.id,
      { desktop_tools: e.target.checked },
      e.target.checked ? '已开启桌面管理员工具' : '已关闭桌面管理员工具'
    );
  });

  $('instDesktopPicker').addEventListener('change', (e) => {
    const row = selectedInstance();
    const val = e.target.value;
    if (!row || !val) return;
    const next = [...new Set([...(row.policy?.desktop_targets || []), val])];
    e.target.value = '';
    void saveInstancePatch(row.id, { desktop_targets: next }, '已添加桌面发送目标');
  });

  $('instCustomAllow').addEventListener('change', (e) => {
    const row = selectedInstance();
    if (!row) return;
    const items = e.target.value
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => (s.includes(':') ? s : `${row.id}:GroupMessage:${s}`));
    void saveInstancePatch(
      row.id,
      { group_allow: items },
      '已更新自定义白名单'
    );
  });
}

/* ---------------- 消息记录 ---------------- */

function buildCombinedRows() {
  const msgs = state.rows.map((r) => ({ ...r, _kind: rowKind(r) }));
  const errs = state.errors.map((e) => ({
    ts: e.ts,
    umo: e.umo || '',
    conv: e.conv || '',
    text: e.text || '发送失败',
    _kind: 'err',
  }));
  return [...msgs, ...errs].sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || '')));
}

function renderRows() {
  const host = $('rows');
  if (!host) return;
  const expanded = new Set([...host.querySelectorAll('.trace[open]')].map(x => x.dataset.recordId).filter(Boolean));
  host.textContent = '';

  const combined = buildCombinedRows();
  const failures = combined.filter(x=>x._kind === 'err').length;
  $('errCountText').textContent = failures ? `(${failures})` : '';

  if (state.lockedUmo) {
    $('lockedConvBar').hidden = false;
    $('lockedConvLabel').textContent = `会话：${friendlyConvLabel(state.lockedUmo)}`;
  } else {
    $('lockedConvBar').hidden = true;
  }

  const filter = state.msgFilter;
  const q = state.msgQuery.trim().toLowerCase();
  const shown = combined.filter((row) => {
    if (state.msgInstance && row.umo?.split(':', 1)[0] !== state.msgInstance) return false;
    if (state.lockedUmo && row.umo !== state.lockedUmo) return false;
    if (filter === 'in' && row._kind !== 'in') return false;
    if (filter === 'out' && row._kind !== 'out') return false;
    if (filter === 'at' && !row.mentioned) return false;
    if (filter === 'err' && row._kind !== 'err') return false;
    if (filter === 'accepted' && row.deliveryState !== 'accepted') return false;
    if ((filter === 'unknown' || filter === 'skip') && row._kind !== filter) return false;
    if (q) {
      const hay = `${friendlyConvLabel(row.umo, row.conv, row.convName)} ${row.sender || ''} ${row.text || ''} ${row.umo || ''} ${row.traceId || ''} ${row.errorCode || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  for (const row of shown) {
    const isErr = row._kind === 'err';
    const isOut = row._kind === 'out';
    const item = el(
      'div',
      'msg' + (isOut ? ' out' : '') + (row.notice ? ' notice' : '') + (isErr ? ' err' : '')
    );

    const time = el('span', 'mtime', clock(row.ts));
    time.title = row.ts || '';

    const pill = el('span', 'pill');
    if (row._kind === 'unknown' || row._kind === 'skip') {
      pill.classList.add('attention');
      pill.textContent = row._kind === 'unknown' ? '未知' : '未接管';
    } else if (isErr) {
      pill.classList.add('err');
      pill.textContent = '失败';
    } else if (isOut) {
      pill.classList.add('out');
      if (row.image) pill.classList.add('img');
      pill.textContent = row.image ? '发图' : '发出';
    } else if (row.notice) {
      pill.textContent = '通知';
    } else if (row.mentioned) {
      pill.classList.add('at');
      pill.textContent = '叫到';
    } else {
      pill.textContent = '收到';
    }

    const body = el('div', 'mbody');
    const meta = el('div', 'mmeta');
    const convStr = String(row.conv || '');
    const sep = convStr.indexOf(':');
    const kind = sep > 0 ? convStr.slice(0, sep) : row.umo?.includes(':GroupMessage:') ? 'group' : 'private';
    const whoName = row.dir === 'error' || isErr ? '桥接回执' : row.dir === 'skip' ? '接管判断' : isOut ? 'Coo' : row.notice ? '群通知' : row.sender || '未知';
    const bNode = el('b');
    bNode.append(...marked(whoName, state.msgQuery));
    meta.appendChild(bNode);

    if (row.owner && !row.notice && !isOut && !isErr) {
      meta.appendChild(el('span', 'who owner', '· 管理员'));
    }

    const route = state.status?.platformRoutes?.find(x => x.id === row.umo?.split(':')[0]);
    const service = route ? adapterLabel(route) : ADAPTER_NAMES[row.channel] || row.channel || '跨平台';
    const convTitle = friendlyConvLabel(row.umo, row.conv, row.convName);
    const whereNode = el('span', 'who');
    whereNode.append(document.createTextNode('· '), ...marked(kind === 'private' ? `${service} 私聊` : `${service} · ${convTitle}`, state.msgQuery));
    meta.appendChild(whereNode);

    const text = el('div', 'mtext');
    text.append(...marked(row.text || '', state.msgQuery));
    body.append(meta, text);
    if (row.deliveryState) {
      const detail = el('details', 'trace');
      detail.dataset.recordId = row.recordId || '';
      detail.open = expanded.has(row.recordId);
      const labels = { accepted:'Coo 已接管', sent:'平台已接受发送', declined:'未接管', failed:'发送失败', unknown:row.dir === 'in' ? '接管结果未知' : '发送结果未知' };
      detail.append(el('summary','', labels[row.deliveryState] || '查看处理过程'));
      const times = [['prepareMs','消息准备'],['ackMs','等待接管回执'],['dispatchMs','平台发送'],['totalMs','从接管准备到发出']];
      if (row.trigger) detail.append(el('div','', `已进入 AI 流程 · ${row.trigger === 'preempt' ? '抢占' : '合批'}`));
      for (const [k,label] of times) if (Number.isFinite(row[k])) detail.append(el('div','',`${label}　${row[k]} ms`));
      if (row.traceId) {
        detail.append(el('div','mono',`轮次 ${row.traceId}`));
        for (const peer of state.rows.filter(x=>x.traceId === row.traceId && x.recordId !== row.recordId)) {
          const result = peer.deliveryState === 'unknown' ? (peer.dir === 'in' ? '接管结果未知' : '发送结果未知') : labels[peer.deliveryState];
          detail.append(el('div','',`${clock(peer.ts)} · ${result || '关联消息'}`));
        }
      }
      if (row.deliveryState === 'unknown') detail.append(el('div','attention','没有收到明确回执，请核对原会话，避免重复发送。'));
      if (row.errorCode) detail.append(el('div','mono',String(row.errorCode)));
      if (row.dir === 'skip') detail.append(el('div','','只记录判断原因，未保存聊天正文。'));
      body.append(detail);
    }

    if (row.umo) {
      const acts = el('div', 'mactions');
      const copyBtn = el('button', 'linkbtn mono', row.umo);
      copyBtn.type = 'button';
      copyBtn.title = '点击复制会话标识';
      copyBtn.addEventListener('click', async () => {
        const ok = await copyText(row.umo);
        toast(ok ? '会话标识已复制' : '复制失败', !ok);
      });
      acts.appendChild(copyBtn);

      if (row.umo.includes(':GroupMessage:')) {
        const muted = isUmoExcluded(row.umo);
        const muteBtn = el('button', 'linkbtn', muted ? '已屏蔽 · 恢复' : '对 Coo 屏蔽此群');
        muteBtn.type = 'button';
        muteBtn.style.color = muted ? 'var(--warn)' : '';
        muteBtn.addEventListener('click', async () => {
          if (!state.instanceData) await loadInstances();
          const instId = row.umo.split(':', 1)[0];
          const instRow = state.instanceData?.instances?.find((r) => r.id === instId);
          if (!instRow) return;
          const set = new Set(instRow.policy?.exclude_umos || []);
          if (set.has(row.umo)) set.delete(row.umo);
          else set.add(row.umo);
          await saveInstancePatch(
            instId,
            { exclude_umos: [...set] },
            muted ? `已恢复「${convTitle}」` : `已屏蔽「${convTitle}」`
          );
          renderRows();
        });
        acts.appendChild(muteBtn);
      }
      body.appendChild(acts);
    }

    item.append(time, pill, body);
    host.appendChild(item);
  }

  $('empty').hidden = shown.length > 0;
  $('msgCount').textContent =
    shown.length === combined.length
      ? `${combined.length} 条`
      : `${shown.length} / ${combined.length} 条`;
}

function renderConvs() {
  const host = $('convLog');
  if (!host) return;
  host.textContent = '';
  const list = state.convs || [];
  $('convLogEmpty').hidden = list.length > 0;

  for (const c of list.slice(0, 12)) {
    const isGroup = c.kind === 'group' || String(c.umo || '').includes(':GroupMessage:');
    const row = el(
      'div',
      'clogrow clickable' + (c.umo && state.lockedUmo === c.umo ? ' active' : '')
    );
    row.title = c.umo ? `点击只看 ${c.name || c.umo}` : '';
    row.appendChild(el('span', 'clogkind', isGroup ? '群' : '私聊'));
    const main = el('div', 'clogmain');
    main.appendChild(el('div', 'clogname', friendlyConvLabel(c.umo, c.key, c.name)));
    main.appendChild(el('div', 'clogid', c.umo || c.key || ''));
    row.appendChild(main);
    row.appendChild(el('span', 'clogtime', c.age_sec !== undefined ? ago(c.age_sec) : ''));
    if (c.umo) {
      row.addEventListener('click', () => {
        state.lockedUmo = state.lockedUmo === c.umo ? '' : c.umo;
        renderConvs();
        renderRows();
      });
    }
    host.appendChild(row);
  }
}

function renderToolLog() {
  const host = $('toolLog');
  if (!host) return;
  host.textContent = '';
  const log = state.toolLog || [];
  state.used = new Set(log.map((x) => x.name).filter(Boolean));
  $('toolLogEmpty').hidden = log.length > 0;

  for (const item of log.slice(0, 8)) {
    const row = el('div', 'tlrow' + (item.ok ? '' : ' bad'));
    const dot = el('span', 'tldot');
    const main = el('div', 'tlmain');
    main.appendChild(el('div', 'tlname', item.name || '?'));
    const where = [item.kind === 'private' ? '私聊' : item.kind === 'group' ? '群' : '', item.conv]
      .filter(Boolean)
      .join(' ');
    const who = [item.sender, where].filter(Boolean).join(' · ');
    if (who) main.appendChild(el('div', 'tlmeta', who));
    main.appendChild(el('div', 'tltext', item.text || (item.ok ? '（没有文字返回）' : '失败')));
    const time = el('span', 'tltime', clock(item.ts));
    row.append(dot, main, time);
    host.appendChild(row);
  }
}

function renderRefusals() {
  const node = $('kRefused');
  if (!node) return;
  const r = state.refusals;
  const parts = [];
  if (r.origin) parts.push(`浏览器 ${r.origin}`);
  if (r.query) parts.push(`URL ${r.query}`);
  if (r.token) parts.push(`token ${r.token}`);
  if (r.version) parts.push(`版本 ${r.version}`);
  node.textContent = parts.length ? parts.join(' · ') : '没有';
}

function initMessages() {
  $('recordInstance').addEventListener('change', (e) => {
    state.msgInstance = e.target.value;
    renderRows();
  });
  $('msgSearch').addEventListener('input', (e) => {
    state.msgQuery = e.target.value;
    renderRows();
  });
  $('btnClearConvLock').addEventListener('click', () => {
    state.lockedUmo = '';
    renderConvs();
    renderRows();
  });
  $('msgFilters').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    state.msgFilter = chip.dataset.msg;
    document.querySelectorAll('#msgFilters .chip').forEach((c) => {
      c.classList.toggle('on', c === chip);
      c.setAttribute('aria-pressed', c === chip ? 'true' : 'false');
    });
    renderRows();
  });
}

/* ---------------- 工具与风险（行内胶囊切换 + 自动保存） ---------------- */

function effectiveRisk(tool) {
  return state.declaredRisks[tool.name] || tool.risk || tool.defaultRisk || 'exec';
}

function isToolGranted(tool) {
  if (!tool.active) return false;
  const r = effectiveRisk(tool);
  if (state.wildcard && (r === 'read' || r === 'write')) return true;
  return state.explicitPicked.has(tool.name);
}

function activeTools() {
  return state.tools.filter((t) => t.active !== false);
}

let toolsSaveTimer = 0;
let toolsSaving = false;
let toolsSavePending = false;

function scheduleToolsAutoSave() {
  clearTimeout(toolsSaveTimer);
  toolsSaveTimer = setTimeout(() => void flushToolsAutoSave(), 180);
}

async function flushToolsAutoSave() {
  if (toolsSaving) {
    toolsSavePending = true;
    return;
  }
  toolsSaving = true;
  try {
    const riskEntries = Object.entries(state.declaredRisks)
      .map(([k, v]) => `${k}:${v}`)
      .sort();
    const baseEntries = [...state.expectedRiskEntries].sort();
    const riskChanged =
      JSON.stringify(riskEntries) !== JSON.stringify(baseEntries) ||
      state.wildcard !== state.baseAutoReviewed;

    if (riskChanged && state.status?.mode === 'full') {
      await apiPost('tools/risks', {
        entries: riskEntries,
        autoReviewed: state.wildcard,
        expected: { entries: baseEntries, autoReviewed: state.baseAutoReviewed },
        confirmed: true,
      });
      state.expectedRiskEntries = [...riskEntries];
      state.baseAutoReviewed = state.wildcard;
    }

    const payload = state.wildcard
      ? ['*', ...state.explicitPicked]
      : [...state.explicitPicked];
    await apiPost('tools', { tools: payload });
    state.baseAutoReviewed = state.wildcard;

    const grantedCount = activeTools().filter((t) => isToolGranted(t)).length;
    $('railTools').textContent = String(grantedCount);
    if (state.status) {
      state.status.toolCount = grantedCount;
      $('mTools').textContent = String(grantedCount);
    }
    toast('工具设置已同步');
  } catch (err) {
    toast('保存工具失败：' + (err.message || err), true);
    await loadTools().catch(() => {});
  } finally {
    toolsSaving = false;
    if (toolsSavePending) {
      toolsSavePending = false;
      void flushToolsAutoSave();
    }
  }
}

function updateToolHero() {
  const active = activeTools();
  const total = active.length;
  const parts = { read: 0, write: 0, exec: 0 };
  const totalByRisk = { read: 0, write: 0, exec: 0 };
  let pickedCount = 0;

  for (const t of active) {
    const r = effectiveRisk(t);
    totalByRisk[r] = (totalByRisk[r] || 0) + 1;
    if (isToolGranted(t)) {
      pickedCount++;
      parts[r] = (parts[r] || 0) + 1;
    }
  }

  $('pickedCount').textContent = String(pickedCount);
  $('totalCount').textContent = String(total);
  $('railTools').textContent = String(pickedCount);
  $('settingReviewedTools').checked = state.wildcard;
  if ($('toolSafeHint')) $('toolSafeHint').hidden = state.status?.mode === 'full';

  const sum = parts.read + parts.write + parts.exec;
  for (const [key, id] of [['read', 'mixRead'], ['write', 'mixWrite'], ['exec', 'mixExec']]) {
    $(id).style.width = sum ? `${(parts[key] / sum) * 100}%` : '0%';
  }

  const legend = $('mixLegend');
  legend.textContent = '';
  for (const key of ['read', 'write', 'exec']) {
    const chip = el('span', 'chip dot');
    chip.appendChild(el('span', `swatch ${key}`));
    chip.appendChild(document.createTextNode(`${RISK[key].label} ${parts[key]}`));
    legend.appendChild(chip);
  }

  $('cAll').textContent = String(total);
  $('cRead').textContent = String(totalByRisk.read);
  $('cWrite').textContent = String(totalByRisk.write);
  $('cExec').textContent = String(totalByRisk.exec);
}

function groupTitle(t) {
  const label = (t.plugin_label || t.originName || '').trim();
  if (label) return label;
  return (t.plugin || t.origin || '内置与扩展工具').replace(/^astrbot_plugin_/, '').replace(/_/g, ' ');
}

function groupDir(t) {
  const dir = (t.plugin || '').replace(/^astrbot_plugin_/, '');
  return dir && dir !== groupTitle(t) ? dir : '';
}

function groupTint(key) {
  let hash = 0;
  const s = String(key || '');
  for (let i = 0; i < s.length; i += 1) hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
  return ['var(--accent)', 'var(--ink-blue)', 'var(--warn)', 'var(--violet)'][hash % 4];
}

function visibleTools() {
  const q = state.query.trim().toLowerCase();
  return state.tools.filter((t) => {
    const r = effectiveRisk(t);
    if (state.onlySel && !isToolGranted(t)) return false;
    if (state.risk !== 'all' && r !== state.risk) return false;
    if (!q) return true;
    const desc = t.desc || t.description || '';
    const sig = t.sig || (Array.isArray(t.params) ? t.params.join(', ') : '');
    return (
      t.name.toLowerCase().includes(q) ||
      desc.toLowerCase().includes(q) ||
      sig.toLowerCase().includes(q) ||
      groupTitle(t).toLowerCase().includes(q)
    );
  });
}

function toolRow(t) {
  const active = t.active !== false;
  const granted = isToolGranted(t);
  const r = effectiveRisk(t);
  const row = el('label', 'trow' + (active ? '' : ' off'));

  const box = document.createElement('input');
  box.type = 'checkbox';
  box.checked = granted;
  box.disabled = !active;
  box.setAttribute('aria-label', t.name);

  const knob = el('span', 'tswitch');
  knob.setAttribute('aria-hidden', 'true');

  const info = el('div', 'tinfo');
  const line = el('div', 'tline');
  const name = el('code', 'tname');
  name.append(...marked(t.name, state.query));
  line.appendChild(name);

  const sigText = t.sig || (Array.isArray(t.params) && t.params.length ? t.params.join(', ') : '');
  if (sigText) {
    line.appendChild(el('span', 'tsig', `(${sigText})`));
  }

  const riskBtn = el('button', `riskchip ${r}`, `${(RISK[r] || {}).label || r} ↻`);
  riskBtn.type = 'button';
  riskBtn.title = (RISK[r] || {}).why || '';
  riskBtn.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (state.status?.mode !== 'full') {
      toast('先在「实例接入」开启任一实例的「群聊与私聊」，即可修改工具风险分类', true);
      return;
    }
    const nextRisk = RISK[r]?.next || 'read';
    if (r === 'exec' && !await review('调整工具分类', `${t.name} 将被标为只读。开启自动放行后，此工具也会提供给 Coo。`)) return;
    state.declaredRisks[t.name] = nextRisk;
    renderTools();
    scheduleToolsAutoSave();
  });
  line.appendChild(riskBtn);

  if (!active) line.appendChild(el('span', 'offtag', '已停用'));
  else if (state.used.has(t.name)) line.appendChild(el('span', 'usedtag', '用过'));

  const desc = el('div', 'tdesc');
  desc.append(...marked(t.desc || t.description || '（没有说明）', state.query));

  info.append(line, desc);
  row.append(box, knob, info);

  if (active) {
    box.addEventListener('change', () => {
      if (state.wildcard && (r === 'read' || r === 'write') && !box.checked) {
        state.wildcard = false;
        for (const item of activeTools()) {
          const ir = effectiveRisk(item);
          if ((ir === 'read' || ir === 'write') && item.name !== t.name) {
            state.explicitPicked.add(item.name);
          }
        }
        state.explicitPicked.delete(t.name);
      } else if (box.checked) {
        state.explicitPicked.add(t.name);
      } else {
        state.explicitPicked.delete(t.name);
      }
      renderTools();
      scheduleToolsAutoSave();
    });
  }
  return row;
}

function renderTools() {
  $('toolLoading').hidden = true;
  updateToolHero();

  const shown = visibleTools();
  const groups = new Map();
  for (const t of shown) {
    const key = t.plugin || t.originName || 'default';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }

  const host = $('toolGroups');
  host.textContent = '';
  $('toolEmpty').hidden = !state.toolsLoaded || shown.length > 0;
  if (!shown.length) return;

  for (const [pluginKey, tools] of groups) {
    const card = el('section', 'sheet tgroup');
    const head = el('div', 'ghead');
    const btn = el('button', 'gbtn');
    btn.type = 'button';

    const filtering = Boolean(state.query.trim() || state.risk !== 'all' || state.onlySel);
    const closed = !filtering && state.collapsed.has(pluginKey);
    const chev = el('span', 'chev' + (closed ? ' closed' : ''));
    chev.setAttribute('aria-hidden', 'true');
    btn.appendChild(chev);

    const label = groupTitle(tools[0]);
    const glyph = el('span', 'gglyph', label.trim().slice(0, 1) || '?');
    glyph.style.setProperty('--glyph', groupTint(pluginKey));
    btn.appendChild(glyph);
    btn.appendChild(el('span', 'gname', label));
    const dir = groupDir(tools[0]);
    if (dir) btn.appendChild(el('code', 'gdir', dir));

    const active = tools.filter((t) => t.active !== false);
    const picked = active.filter((t) => isToolGranted(t)).length;
    const count = el('span', 'gcount' + (picked === 0 ? ' zero' : ''));
    count.append(el('b', null, String(picked)), document.createTextNode(`/${active.length}`));
    btn.appendChild(count);

    const body = el('div', 'gbody');
    body.hidden = closed;
    btn.addEventListener('click', () => {
      if (filtering) return;
      body.hidden = !body.hidden;
      chev.classList.toggle('closed', body.hidden);
      if (body.hidden) state.collapsed.add(pluginKey);
      else state.collapsed.delete(pluginKey);
    });

    const act = el('button', 'linkbtn gact');
    act.type = 'button';
    const allOn = active.length > 0 && active.every((t) => isToolGranted(t));
    act.textContent = allOn ? '取消整组' : '整组选中';
    act.disabled = active.length === 0;
    act.addEventListener('click', () => {
      const turnOn = !allOn;
      if (!turnOn && state.wildcard) {
        state.wildcard = false;
        for (const item of activeTools()) {
          const ir = effectiveRisk(item);
          if (ir === 'read' || ir === 'write') state.explicitPicked.add(item.name);
        }
      }
      for (const t of active) {
        if (turnOn) state.explicitPicked.add(t.name);
        else state.explicitPicked.delete(t.name);
      }
      renderTools();
      scheduleToolsAutoSave();
    });

    head.append(btn, act);
    for (const t of tools) body.appendChild(toolRow(t));
    card.append(head, body);
    host.appendChild(card);
  }
}

async function loadTools() {
  $('toolLoading').hidden = false;
  const [data, riskData] = await Promise.all([
    apiGet('tools'),
    apiGet('tools/risks').catch(() => ({ risks: {}, autoReviewed: false })),
  ]);
  state.tools = Array.isArray(data.items) ? data.items : [];
  state.declaredRisks = { ...(riskData.risks || {}) };
  state.expectedRiskEntries = Object.entries(state.declaredRisks)
    .map(([k, v]) => `${k}:${v}`)
    .sort();
  const sel = Array.isArray(data.selected) ? data.selected : [];
  state.wildcard = Boolean(data.all || sel.includes('*'));
  state.baseAutoReviewed = state.wildcard;
  state.explicitPicked = new Set(sel.filter((x) => x !== '*'));
  state.toolsLoaded = true;
  renderTools();
}

function disarmClear() {
  state.armClear = false;
  clearTimeout(state.armTimer);
  const btn = $('btnClear');
  if (!btn) return;
  btn.classList.remove('armed');
  btn.textContent = '清空选择';
}

function initTools() {
  $('settingReviewedTools').addEventListener('change', async (e) => {
    if (e.target.checked && !await review('自动放行已分类工具', '已标为读、写的工具都将交给 Coo，包括以后新增并完成分类的工具。')) { e.target.checked = false; return; }
    state.wildcard = e.target.checked;
    renderTools();
    scheduleToolsAutoSave();
  });
  $('toolSearch').addEventListener('input', (e) => {
    state.query = e.target.value;
    renderTools();
  });
  $('riskChips').addEventListener('click', (e) => {
    const chip = e.target.closest('.segbtn');
    if (!chip) return;
    state.risk = chip.dataset.risk;
    document.querySelectorAll('#riskChips .segbtn').forEach((c) => c.classList.toggle('on', c === chip));
    renderTools();
  });
  $('onlySel').addEventListener('change', (e) => {
    state.onlySel = e.target.checked;
    renderTools();
  });
  $('btnClearFilters').addEventListener('click', () => {
    state.query = '';
    state.risk = 'all';
    state.onlySel = false;
    $('toolSearch').value = '';
    $('onlySel').checked = false;
    document.querySelectorAll('#riskChips .segbtn').forEach((c) => c.classList.toggle('on', c.dataset.risk === 'all'));
    renderTools();
  });
  $('btnReadOnly').addEventListener('click', () => {
    state.wildcard = false;
    state.explicitPicked.clear();
    for (const t of activeTools()) {
      if (effectiveRisk(t) === 'read') state.explicitPicked.add(t.name);
    }
    renderTools();
    scheduleToolsAutoSave();
  });
  $('btnClear').addEventListener('click', () => {
    const anyOn = activeTools().some((t) => isToolGranted(t));
    if (!anyOn) {
      toast('现在就是空的');
      return;
    }
    if (!state.armClear) {
      state.armClear = true;
      $('btnClear').classList.add('armed');
      $('btnClear').textContent = '再点一次清空';
      clearTimeout(state.armTimer);
      state.armTimer = setTimeout(disarmClear, 3200);
      return;
    }
    disarmClear();
    state.wildcard = false;
    state.explicitPicked.clear();
    renderTools();
    scheduleToolsAutoSave();
  });

  document.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) || '';
    const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
    if (e.key === '/' && !typing) {
      e.preventDefault();
      if (state.panel === 'records') {
        $('msgSearch').focus();
      } else {
        if (state.panel !== 'tools') setPanel('tools');
        $('toolSearch').focus();
      }
    }
  });
}

/* ---------------- 连接、令牌、图片与语音 ---------------- */

async function loadConnectionSettings() {
  try {
    const data = await apiGet('settings/connection');
    fillConnectionForm(data);
    $('connFormMsg').textContent = '';
  } catch (err) {
    $('connFormMsg').textContent = `读取失败：${err.message || err}`;
  }
}

function fillConnectionForm(data) {
  state.connBaseline = {
    enabled: Boolean(data.enabled),
    host: data.host,
    port: Number(data.port),
    maxSends: Number(data.maxSends),
  };
  $('settingEnabled').checked = state.connBaseline.enabled;
  const mode = data.host === '127.0.0.1' ? 'local' : data.host === '0.0.0.0' ? 'remote' : 'custom';
  $('settingHostMode').value = mode;
  $('settingHost').value = data.host;
  $('settingHostRow').hidden = mode !== 'custom';
  $('settingPort').value = String(data.port);
  $('settingMaxSends').value = String(data.maxSends);
  syncConnButtons();
}

function readConnectionForm() {
  const mode = $('settingHostMode').value;
  return {
    enabled: $('settingEnabled').checked,
    host: mode === 'local' ? '127.0.0.1' : mode === 'remote' ? '0.0.0.0' : $('settingHost').value.trim(),
    port: Number($('settingPort').value),
    maxSends: Number($('settingMaxSends').value),
  };
}

function syncConnButtons() {
  if (!state.connBaseline) return;
  const draft = readConnectionForm();
  const changed = JSON.stringify(draft) !== JSON.stringify(state.connBaseline);
  $('btnConnSave').disabled = !changed;
  $('btnConnRevert').hidden = !changed;
}

function initConnectionSettings() {
  const form = $('connectionSettings');
  $('settingHostMode').addEventListener('change', () => {
    $('settingHostRow').hidden = $('settingHostMode').value !== 'custom';
    syncConnButtons();
  });
  form.addEventListener('input', syncConnButtons);
  form.addEventListener('change', syncConnButtons);
  $('btnConnRevert').addEventListener('click', () => {
    if (state.connBaseline) fillConnectionForm(state.connBaseline);
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.connBaseline || !form.reportValidity()) return;
    $('btnConnSave').disabled = true;
    try {
      const saved = await apiPost('settings/connection', {
        ...readConnectionForm(),
        expected: state.connBaseline,
        confirmed: true,
      });
      fillConnectionForm(saved);
      $('connFormMsg').textContent = '连接设置已应用。';
      toast('连接设置已保存');
      await refresh().catch(() => {});
    } catch (err) {
      $('connFormMsg').textContent = `保存失败：${err.message || err}`;
      toast(err.message || '保存连接设置失败', true);
      syncConnButtons();
    }
  });
}

async function loadImageSettings() {
  try {
    const data = await apiGet('settings/images');
    state.imageBaseline = { mode: data.mode, provider: data.provider };
    $('settingImageMode').value = data.mode;
    const providers = new Set(data.providers || []);
    if (data.provider) providers.add(data.provider);
    $('settingVision').replaceChildren(
      new Option('自动选择带 Vision / VL 的模型', ''),
      ...[...providers].map((id) => new Option(id, id))
    );
    $('settingVision').value = data.provider || '';
    $('settingVisionRow').hidden = !['auto', 'describe'].includes(data.mode);
  } catch (err) {
    toast('读取图片设置失败：' + (err.message || err), true);
  }
}

function initImageSettings() {
  const saveNow = async () => {
    if (!state.imageBaseline) return;
    const mode = $('settingImageMode').value;
    const provider = $('settingVision').value;
    $('settingVisionRow').hidden = !['auto', 'describe'].includes(mode);
    try {
      const saved = await apiPost('settings/images', {
        mode,
        provider,
        expected: state.imageBaseline,
      });
      state.imageBaseline = { mode: saved.mode, provider: saved.provider };
      toast('图片设置已保存');
      void refresh().catch(() => {});
    } catch (err) {
      toast('保存图片设置失败：' + (err.message || err), true);
    }
  };
  $('settingImageMode').addEventListener('change', saveNow);
  $('settingVision').addEventListener('change', saveNow);
}

/* ---------------- 消息组件 ---------------- */

let loadComponentSettings = async () => {};

function initComponentSettings() {
  const form = $('componentSettings');
  if (!form) return;
  const controls = $('componentControls');
  const scope = $('componentScope');
  const source = $('componentSource');
  const inheritance = $('componentInherit');
  const feedback = $('componentFeedback');
  const save = $('componentSave');
  const discard = $('componentDiscard');
  const reload = $('componentReload');
  const options = new Map();
  const fields = new Map();
  const drafts = new Map();
  const names = {
    text: '正文', id: '编号', name: '名称', size: '大小', duration: '时长', summary: '摘要',
    width: '宽', height: '高', sender: '发送者', time: '时间', kind: '类型', title: '标题', url: '链接',
    cover: '封面链接', audio: '音频链接', forward_id: '转发引用', target: '对象', result: '结果',
    lat: '纬度', lon: '经度', app: '应用', style: '按钮样式',
  };
  const groups = {
    '文字与媒体': ['plain', 'image', 'record', 'video', 'file'],
    '引用与转发': ['reply', 'forward', 'node', 'nodes'],
    '分享与卡片': ['share', 'contact', 'location', 'music', 'json'],
    '提及与互动': ['at', 'face', 'poke', 'rps', 'dice', 'shake', 'actionrow', 'button', 'buttoninteraction', 'unknown'],
  };
  const hints = {
    page_size: ['componentDirectory', '条', '可填 1–120 条。回执较长时提前分页，下页从最后已列出的一条继续。'],
    scan_depth: ['componentDirectory', '层', '可取消额外层数限制。工具最多定位 24 层，取不到的部分会标明。'],
    scan_limit: ['componentDirectory', '个', '不限时尽量统计适配器返回的完整目录，超时会提示总数待确认。'],
    media_count: ['componentMedia', '个', '可填 0–8 个。填 0 关闭自动附原件，仍可按位置读取。'],
    media_mib: ['componentMedia', 'MiB', '单批传输上限为 6 MiB。'],
    text_limit: ['componentText', '字', '可取消额外字数裁剪，单个组件最多保留 24,000 字，长正文可续读。'],
  };
  let data;
  let busy = false;
  let currentScope = '';
  let inherit = false;
  let notice = '';
  const baseline = () =>
    currentScope
      ? Object.hasOwn(data.overrides, currentScope)
        ? data.overrides[currentScope]
        : null
      : data.global;
  const snapshot = () => ({
    inherit,
    raw: [...options].map(([key, r]) => [key, r.mode?.value, r.input.value]),
    kinds: [...fields].filter(([, r]) => r.select.value === 'summary').map(([key]) => key).sort(),
  });
  const stateFrom = (saved) => {
    const value = saved ?? data.global;
    return {
      inherit: saved === null,
      raw: [...options].map(([key, r]) => [
        key,
        r.mode ? (value[key] === null ? 'unlimited' : 'limited') : undefined,
        String(value[key] ?? r.rule.default),
      ]),
      kinds: [...value.summary_only].sort(),
    };
  };
  const savedSnapshot = () => stateFrom(baseline());
  const changed = () => {
    const draft = snapshot();
    const saved = savedSnapshot();
    if (draft.inherit || saved.inherit) return draft.inherit !== saved.inherit;
    return (
      JSON.stringify(draft.raw.map(([k, m, v]) => [k, m, m === 'unlimited' ? '' : v])) !==
        JSON.stringify(saved.raw.map(([k, m, v]) => [k, m, m === 'unlimited' ? '' : v])) ||
      JSON.stringify(draft.kinds) !== JSON.stringify(saved.kinds)
    );
  };
  const sync = () => {
    if (!data) return null;
    const effective = {};
    let errors = 0;
    for (const [key, r] of options) {
      const unlimited = r.mode?.value === 'unlimited';
      r.inputBox.hidden = unlimited;
      r.input.disabled = busy || inherit || unlimited;
      if (r.mode) r.mode.disabled = busy || inherit;
      const invalid =
        !unlimited &&
        (!/^\d+$/.test(r.input.value) ||
          !Number.isSafeInteger(r.input.valueAsNumber) ||
          r.input.valueAsNumber < r.rule.min ||
          r.input.valueAsNumber > r.rule.max);
      r.input.setAttribute('aria-invalid', String(invalid));
      r.error.textContent = invalid
        ? '请输入 ' + r.rule.min + '–' + r.rule.max.toLocaleString('zh-CN') + ' 的整数。'
        : '';
      if (invalid) errors++;
      effective[key] = unlimited ? null : r.input.valueAsNumber;
    }
    for (const r of fields.values()) {
      r.select.disabled = busy || inherit;
      r.badge.textContent = r.select.selectedOptions[0]?.textContent ?? '';
    }
    const dirty = changed();
    const prefix = inherit === (baseline() === null) ? '当前使用' : '保存后使用';
    source.textContent = currentScope ? prefix + (inherit ? '全局默认' : '实例设置') : '供未单独设置的实例使用';
    inheritance.hidden = !currentScope;
    inheritance.textContent = inherit ? '为此实例自定义' : '恢复继承全局';
    inheritance.disabled = scope.disabled = busy;
    reload.disabled = busy;
    save.disabled = busy || !dirty;
    discard.disabled = busy || !dirty;
    feedback.textContent = busy
      ? '正在保存…'
      : notice || (errors ? '检查标出的问题后再保存。' : dirty ? '有未保存更改' : '设置已同步');
    return errors ? null : { ...effective, summary_only: snapshot().kinds };
  };
  const show = (draft = drafts.get(currentScope) ?? savedSnapshot()) => {
    inherit = draft.inherit;
    for (const [key, mode, number] of draft.raw) {
      const r = options.get(key);
      if (r.mode) r.mode.value = mode;
      r.input.value = number;
    }
    for (const [key, r] of fields) r.select.value = draft.kinds.includes(key) ? 'summary' : 'details';
    sync();
  };
  function renderControls() {
    for (const [key, [slot, unit, description]] of Object.entries(hints)) {
      const rule = data.options[key];
      const row = el('div', 'component-setting');
      const top = el('div', 'component-setting-top');
      const label = el('label', '', rule.label);
      const value = el('div', 'component-value');
      const inputBox = el('div', 'component-value');
      const input = document.createElement('input');
      const help = el('p', 'component-help', description);
      const error = el('p', 'component-error');
      input.className = 'kvselect';
      input.type = 'number';
      input.inputMode = 'numeric';
      input.step = '1';
      input.id = 'component-' + key;
      input.min = rule.min;
      input.max = rule.max;
      help.id = input.id + '-help';
      error.id = input.id + '-error';
      input.setAttribute('aria-describedby', help.id + ' ' + error.id);
      label.htmlFor = input.id;
      let mode;
      if (rule.unlimited) {
        mode = el('select', 'kvselect');
        mode.setAttribute('aria-label', rule.label + '的限制方式');
        mode.add(new Option('自定义', 'limited'));
        mode.add(new Option('不限', 'unlimited'));
        value.append(mode);
      }
      inputBox.append(input, el('span', 'component-unit', unit));
      value.append(inputBox);
      top.append(label, value);
      row.append(top, help, error);
      $(slot).append(row);
      options.set(key, { rule, mode, input, inputBox, error });
    }
    $('componentCatalogCount').textContent = data.types.length + ' 种';
    const byKey = new Map(data.types.map((row) => [row.key, row]));
    const describe = (keys) => keys.map((k) => names[k] || k).join('、') || '组件类型';
    for (const [title, keys] of Object.entries(groups)) {
      const section = el('section', 'component-type-group');
      section.append(el('h3', '', title));
      for (const key of keys) {
        const row = byKey.get(key);
        if (!row) continue;
        const item = el('details', 'component-type');
        const head = el('summary', '', row.label);
        const badge = el('span', 'component-type-mode');
        const select = el('select', 'kvselect');
        select.setAttribute('aria-label', row.label + '字段范围');
        select.add(new Option('详细', 'details'));
        select.add(new Option('摘要', 'summary'));
        head.append(badge);
        item.append(
          head,
          select,
          el('p', 'sh-desc', '详细 · ' + describe(row.fields)),
          el('p', 'sh-desc', '摘要 · ' + describe(row.summary))
        );
        fields.set(key, { select, badge });
        section.append(item);
      }
      $('componentTypes').append(section);
    }
  }
  async function load(refreshing = false) {
    if (busy || (data && !refreshing)) return;
    const previous = data;
    const draft = previous && changed() ? snapshot() : undefined;
    const status = $('componentLoadStatus');
    busy = true;
    reload.hidden = true;
    if (previous) sync();
    status.textContent = '正在读取设置…';
    try {
      data = await apiGet('settings/components');
      scope.replaceChildren(new Option('全局默认', ''), ...data.instances.map((id) => new Option(id, id)));
      if (!previous) renderControls();
      if (!data.instances.includes(currentScope)) currentScope = '';
      scope.value = currentScope;
      $('componentScopeInfo').hidden = controls.hidden = false;
      status.textContent = '';
      notice = draft ? '已读取最新设置，当前草稿仍在。确认后可重新保存。' : '';
    } catch (error) {
      data = previous;
      status.textContent = '读取失败 · ' + (error.message || error);
      reload.hidden = false;
    } finally {
      busy = false;
      if (data) show(draft ?? savedSnapshot());
    }
  }
  loadComponentSettings = () => load();
  reload.addEventListener('click', () => void load(true));
  scope.addEventListener('change', () => {
    if (changed()) drafts.set(currentScope, snapshot());
    else drafts.delete(currentScope);
    currentScope = scope.value;
    notice = '';
    show();
  });
  inheritance.addEventListener('click', () => {
    notice = '';
    if (inherit) {
      inherit = false;
      sync();
    } else {
      show(stateFrom(null));
    }
  });
  discard.addEventListener('click', () => {
    drafts.delete(currentScope);
    notice = '';
    show(savedSnapshot());
  });
  form.addEventListener('input', () => {
    notice = '';
    sync();
  });
  form.addEventListener('change', () => {
    notice = '';
    sync();
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy || !changed()) return;
    const value = sync();
    if (!inherit && !value) {
      form.querySelector('[aria-invalid="true"]')?.focus();
      return;
    }
    const wasFocused = document.activeElement;
    busy = true;
    notice = '';
    sync();
    try {
      data = await apiPost('settings/components', {
        instance: currentScope,
        expected: baseline(),
        inherit,
        value,
      });
      reload.hidden = true;
      drafts.delete(currentScope);
      notice = '已保存，之后收到的消息会使用这些设置。';
      toast('消息组件设置已保存');
      show(savedSnapshot());
    } catch (error) {
      notice = '保存失败 · ' + (error.message || error);
      toast('保存失败：' + (error.message || error), true);
      reload.hidden = false;
    } finally {
      busy = false;
      sync();
      if (wasFocused && !wasFocused.disabled) wasFocused.focus({ preventScroll: true });
    }
  });
}

/* ---------------- 访问令牌 ---------------- */

const TOKEN_BTN = { copy: 'btnTokenCopy', rotate: 'btnTokenRotate', clear: 'btnTokenClear' };
const TOKEN_LABEL = { copy: '复制', rotate: '生成（轮换）', clear: '清除' };
const TOKEN_ARMED = { rotate: '再点一次生成', clear: '再点一次清除' };

function disarmToken() {
  state.tokenArm.action = '';
  clearTimeout(state.tokenArm.timer);
  for (const [action, id] of Object.entries(TOKEN_BTN)) {
    const btn = $(id);
    if (!btn) continue;
    btn.classList.remove('armed');
    btn.textContent = TOKEN_LABEL[action];
  }
}

function armToken(action) {
  disarmToken();
  state.tokenArm.action = action;
  const btn = $(TOKEN_BTN[action]);
  if (btn) {
    btn.classList.add('armed');
    btn.textContent = TOKEN_ARMED[action];
  }
  state.tokenArm.timer = setTimeout(disarmToken, 4000);
}

function clearOnceToken() {
  const box = $('tokenOnceBox');
  const input = $('tokenOnce');
  if (input) {
    input.value = '';
    input.removeAttribute('value');
  }
  if (box) box.hidden = true;
}

function initToken() {
  const onCopy = async () => {
    disarmToken();
    try {
      const data = await apiGet('token');
      if (!data.token) {
        toast('当前为本机免密，尚未设置 token', true);
        return;
      }
      const ok = await copyText(data.token);
      toast(ok ? 'token 已复制' : '复制失败，请手动复制', !ok);
    } catch (err) {
      toast('读取 token 失败：' + (err.message || err), true);
    }
  };
  $('btnTokenCopy').addEventListener('click', onCopy);
  $('kToken').addEventListener('click', onCopy);
  $('btnTokenOnceCopy').addEventListener('click', async () => {
    const val = $('tokenOnce').value;
    if (!val) return;
    const ok = await copyText(val);
    toast(ok ? 'token 已复制' : '复制失败', !ok);
  });

  $('btnTokenRotate').addEventListener('click', async () => {
    if (state.tokenBusy) return;
    if (state.tokenArm.action !== 'rotate') {
      clearOnceToken();
      armToken('rotate');
      toast('生成新 token 会断开现有连接，再点一次确认', true);
      return;
    }
    disarmToken();
    state.tokenBusy = true;
    try {
      const data = await apiPost('token', { action: 'generate' });
      if (data.token) {
        $('tokenOnce').value = data.token;
        $('tokenOnceBox').hidden = false;
        await copyText(data.token);
        toast('已生成新 token 并复制');
      }
      await refresh().catch(() => {});
    } catch (err) {
      toast('生成失败：' + (err.message || err), true);
    } finally {
      state.tokenBusy = false;
    }
  });

  $('btnTokenClear').addEventListener('click', async () => {
    if (state.tokenBusy) return;
    if (state.tokenArm.action !== 'clear') {
      clearOnceToken();
      armToken('clear');
      toast('清除后跨机连接将失效，再点一次确认', true);
      return;
    }
    disarmToken();
    state.tokenBusy = true;
    try {
      await apiPost('token', { action: 'clear' });
      clearOnceToken();
      toast('token 已清除，本机仍可免密连接');
      await refresh().catch(() => {});
    } catch (err) {
      toast('清除失败：' + (err.message || err), true);
    } finally {
      state.tokenBusy = false;
    }
  });

  window.addEventListener('pagehide', clearOnceToken);
  window.addEventListener('beforeunload', clearOnceToken);
}

/* ---------------- 语音 ---------------- */

function voiceMsg(text, bad = false) {
  const node = $('voiceMsg');
  node.textContent = text || '';
  node.className = 'msgline' + (bad ? ' bad' : '');
}

function providerText(info) {
  if (!info || !info.id) return '未配置';
  const model = info.model && info.model !== info.id ? ` · ${info.model}` : '';
  return `${info.id}${model}`;
}

function fillProviders(select, items, currentId) {
  select.replaceChildren(
    new Option('跟随 AstrBot 当前 Provider', ''),
    ...items.map((item) => new Option(item.id, item.id))
  );
  select.value = items.some((i) => i.id === currentId) ? currentId : '';
}

function renderVoice(data) {
  const choices = state.convs.filter(c => state.instanceData?.instances?.some(r => r.id === c.umo?.split(':')[0] && r.enabled && r.capabilities?.sessionSend));
  $('voiceTarget').replaceChildren(new Option('选择测试语音的目标…',''), ...choices.map(c=>new Option(`${friendlyConvLabel(c.umo,c.key,c.name)} · ${c.umo.split(':')[0]}`,c.umo)));
  const stt = data.stt || {};
  const tts = data.tts || {};
  const providers = data.providers || { tts: [], stt: [] };
  const hasStt = Boolean(stt.id || (providers.stt || []).length);
  const hasTts = Boolean(tts.id || (providers.tts || []).length);

  $('sttName').textContent = providerText(stt.id ? stt : providers.stt?.[0]);
  $('sttPill').className = !hasStt ? 'pill bad' : !data.sttEnabled ? 'pill' : 'pill ok';
  $('sttPill').textContent = !hasStt ? '未配置' : !data.sttEnabled ? '已关闭' : '可用';

  $('ttsName').textContent = providerText(tts.id ? tts : providers.tts?.[0]);
  $('ttsPill').className = !hasTts ? 'pill bad' : !data.enabled ? 'pill' : 'pill ok';
  $('ttsPill').textContent = !hasTts ? '未配置' : !data.enabled ? '已关闭' : '可用';

  fillProviders($('ttsProvider'), providers.tts || [], data.ttsProviderId || '');
  fillProviders($('sttProvider'), providers.stt || [], data.sttProviderId || '');
  $('sttEnabled').checked = Boolean(data.sttEnabled);
  $('ttsEnabled').checked = Boolean(data.enabled);
  $('ttsMaxChars').value = String(data.maxChars ?? 120);
}

async function loadVoice() {
  const data = await apiGet('voice');
  renderVoice(data);
}

function initVoice() {
  const saveField = async (payload, okMsg) => {
    try {
      await apiPost('voice', payload);
      await loadVoice();
      toast(okMsg);
      void refresh().catch(() => {});
    } catch (err) {
      toast('保存失败：' + (err.message || err), true);
      await loadVoice().catch(() => {});
    }
  };
  $('sttEnabled').addEventListener('change', (e) =>
    saveField({ stt_enabled: e.target.checked }, e.target.checked ? '已开启语音转写' : '已关闭语音转写')
  );
  $('sttProvider').addEventListener('change', (e) =>
    saveField({ stt_provider_id: e.target.value }, '已更新语音转写服务')
  );
  $('ttsEnabled').addEventListener('change', (e) =>
    saveField({ enabled: e.target.checked }, e.target.checked ? '已允许语音回复' : '已关闭语音回复')
  );
  $('ttsProvider').addEventListener('change', (e) =>
    saveField({ tts_provider_id: e.target.value }, '已更新语音合成服务')
  );
  $('ttsMaxChars').addEventListener('change', (e) => {
    if (!e.target.reportValidity()) return;
    void saveField({ max_chars: e.target.valueAsNumber }, '已保存语音字数上限');
  });

  $('btnVoicePreview').addEventListener('click', async () => {
    const text = $('ttsText').value.trim();
    if (!text) {
      voiceMsg('先写一句要读的话。', true);
      return;
    }
    $('btnVoicePreview').disabled = true;
    voiceMsg('合成中…');
    try {
      const data = await apiPost('voice/preview', { text });
      const player = $('voicePlayer');
      player.src = `data:${data.mime || 'audio/mpeg'};base64,${data.audio}`;
      player.hidden = false;
      player.play().catch(() => {});
      voiceMsg(`已生成 ${data.chars || text.length} 字语音`);
    } catch (err) {
      voiceMsg(err.message || String(err), true);
    } finally {
      $('btnVoicePreview').disabled = false;
    }
  });

  $('btnVoiceSend').addEventListener('click', async () => {
    const text = $('ttsText').value.trim();
    if (!text) {
      voiceMsg('先写一句要读的话。', true);
      return;
    }
    const umo = $('voiceTarget').value;
    if (!umo) return voiceMsg('请先选择目标会话。',true);
    if (!await review('发送测试语音', `将发送到 ${$('voiceTarget').selectedOptions[0].textContent}\n${text}`, '发送')) return;
    $('btnVoiceSend').disabled = true;
    voiceMsg('发送中…');
    try {
      const data = await apiPost('voice/test', { text, umo });
      voiceMsg(data.voice ? `已发往 ${data.conv || '最近会话'}` : data.note || '未发出语音', !data.voice);
    } catch (err) {
      voiceMsg(err.message || String(err), true);
    } finally {
      $('btnVoiceSend').disabled = false;
    }
  });
}

/* ---------------- SSE 实时流 ---------------- */

const stream = { handle: null, timer: 0, watch: 0, tries: 0, gen: 0, state: 'idle' };

function setLive(mode) {
  stream.state = mode;
  const band = $('liveband');
  const label = $('liveLabel');
  if (label) label.textContent = mode === 'live' ? '实时' : mode === 'retry' ? '重连中' : '已断开';
  if (band) band.dataset.live = mode;
}

function markStreamLive() {
  clearTimeout(stream.timer);
  stream.timer = 0;
  clearTimeout(stream.watch);
  stream.tries = 0;
  if (stream.state !== 'live') setLive('live');
}

function closeHandle(h) {
  if (!h) return;
  try {
    if (typeof h.abort === 'function') h.abort();
    else if (typeof h.close === 'function') h.close();
    else if (typeof h === 'function') h();
  } catch {}
}

function streamDown() {
  stream.tries += 1;
  clearTimeout(stream.watch);
  closeHandle(stream.handle);
  stream.handle = null;
  setLive(stream.tries > 2 ? 'off' : 'retry');
  clearTimeout(stream.timer);
  stream.timer = setTimeout(connectStream, 5000);
}

function parseSSEPayload(ev) {
  if (!ev) return null;
  if (typeof ev === 'object' && ev.parsed) return ev.parsed;
  if (typeof ev === 'string') {
    try {
      return JSON.parse(ev);
    } catch {
      return null;
    }
  }
  return typeof ev === 'object' ? ev : null;
}

function connectStream() {
  clearTimeout(stream.timer);
  stream.timer = 0;
  clearTimeout(stream.watch);
  closeHandle(stream.handle);
  stream.handle = null;

  const gen = ++stream.gen;
  try {
    const handle = bridge.subscribeSSE('events', {
      onOpen() {
        if (gen !== stream.gen) return;
        const wasRetry = stream.tries > 0 || !state.status;
        markStreamLive();
        if (wasRetry) refresh().catch(() => {});
      },
      onMessage(ev) {
        if (gen !== stream.gen) return;
        markStreamLive();
        const d = parseSSEPayload(ev);
        if (!d || typeof d !== 'object') return;

        if (d.type === 'snapshot') {
          applyStatus(d);
          return;
        }
        if (d.type === 'message') {
          if (d.recordId && state.rows.some(x => x.recordId === d.recordId)) return;
          state.rows.unshift(d);
          if (state.rows.length > 120) state.rows.length = 120;
          if (d.umo && d.dir !== 'skip') mergeConversations([{ umo: d.umo, key: d.conv, name: d.convName || '' }]);
          if (state.status && d.stats) state.status.stats = d.stats;
          if (d.dir === 'error' || d.deliveryState === 'unknown') {
            if (state.panel !== 'records') $('railErrDot').hidden = false;
            toast(d.deliveryState === 'unknown' ? '回执未知，请核对会话' : '发送失败，查看消息记录',true);
          }
          drawActivity();
          renderConvs();
          renderRows();
          return;
        }
        if (d.type === 'error') {
          state.errors.unshift({
            ts: d.ts || new Date().toISOString(),
            text: d.text || '发送失败',
            umo: d.umo || '',
            conv: d.conv || '',
          });
          if (state.errors.length > 40) state.errors.length = 40;
          if (state.status?.stats) {
            state.status.stats.failed = (state.status.stats.failed || 0) + 1;
            $('mFailed').textContent = state.status.stats.failed;
          }
          if (state.panel !== 'records') {
            state.unreadErrors += 1;
            $('railErrDot').hidden = false;
          }
          renderRows();
          toast(d.text || '发送失败', true);
          return;
        }
        if (d.type === 'tool') {
          state.toolLog.unshift(d);
          if (state.toolLog.length > 12) state.toolLog.length = 12;
          renderToolLog();
          if (state.panel === 'tools' && state.toolsLoaded) renderTools();
          return;
        }
        if (d.type === 'mode') {
          const prevMode = state.status?.mode;
          const prevConn = Boolean(state.status?.connected);
          if (state.status) {
            if (d.mode) state.status.mode = d.mode;
            if (typeof d.synced === 'boolean') state.status.connected = d.synced;
          }
          if (prevMode !== d.mode || prevConn !== Boolean(d.synced)) {
            refresh().catch(() => {});
          }
          return;
        }
        if (['connected', 'disconnected', 'listening', 'info'].includes(d.type)) {
          if (d.text) toast(d.text, d.type === 'disconnected');
          refresh().catch(() => {});
        }
      },
      onError() {
        if (gen !== stream.gen) return;
        setLive('retry');
        if (!stream.timer) {
          stream.timer = setTimeout(() => {
            if (gen === stream.gen && stream.state !== 'live') streamDown();
          }, 6000);
        }
      },
    });
    stream.handle = handle;
  } catch {
    streamDown();
    return;
  }

  stream.watch = setTimeout(() => {
    if (gen === stream.gen && stream.state === 'idle') setLive('retry');
  }, 8000);
}

/* ---------------- 启动 ---------------- */

async function main() {
  try {
    await bridge?.ready?.();
  } catch (e) {
    toast('面板桥接未就绪：' + (e.message || e), true);
  }

  void adoptHostTheme();

  document.querySelectorAll('[data-panel], [data-open-panel]').forEach((btn) => {
    btn.addEventListener('click', () => setPanel(btn.dataset.panel || btn.dataset.openPanel));
  });

  const copyWsAddr = async () => {
    const address = $('externalEndpoint').value.trim() || wsUrlOfStatus(state.status);
    let valid = false;
    try {
      const url = new URL(address);
      valid = ['ws:','wss:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash && !['0.0.0.0','[::]'].includes(url.hostname);
    } catch {}
    if (!valid) { setPanel('connection'); $('externalEndpoint').focus(); toast('请填写可访问的 WS 或 WSS 地址',true); return; }
    const ok = await copyText(address);
    toast(ok ? 'WebSocket 地址已复制' : '复制失败', !ok);
  };
  $('railAddr').addEventListener('click', copyWsAddr);
  $('copyEndpoint').addEventListener('click', copyWsAddr);
  for (const button of document.querySelectorAll('[data-metric]')) button.onclick = () => openRecords(button.dataset.metric);
  $('headWsCopy').addEventListener('click', copyWsAddr);
  $('overviewCopyWs').addEventListener('click', copyWsAddr);

  $('btnRestart').addEventListener('click', async () => {
    if (!await review('重新监听', 'Coo 会短暂断开并重新连接。','重开监听')) return;
    try {
      await apiPost('restart', {});
      toast('已重开监听');
      await refresh();
    } catch (e) {
      toast(e.message || String(e), true);
    }
  });

  $('metricTools').addEventListener('click', () => setPanel('tools'));

  $('btnReset').addEventListener('click', async () => {
    if (!await review('清空本次运行记录', '将清空本次统计、桥内消息流水与工具回执，保留消息去重和 Coo 历史。','清空记录')) return;
    try {
      await apiPost('reset', {});
      state.rows = [];
      state.errors = [];
      state.unreadErrors = 0;
      state.toolLog = [];
      $('railErrDot').hidden = true;
      renderRows();
      renderToolLog();
      toast('已清空统计和消息记录');
      await refresh();
    } catch (e) {
      toast(e.message || String(e), true);
    }
  });

  initInstances();
  initMessages();
  initTools();
  initConnectionSettings();
  initImageSettings();
  initComponentSettings();
  initToken();
  initVoice();

  try {
    await Promise.all([refresh(), loadInstances()]);
  } catch (e) {
    toast('读取状态失败：' + (e.message || e), true);
  }
  connectStream();

  const requested = new URLSearchParams(location.search).get('panel');
  const wanted = ['qq', 'discord', 'groups', 'private'].includes(requested) ? 'instances' : requested;
  if (wanted && PANELS[wanted]) setPanel(wanted);

  setInterval(() => {
    if (document.hidden) return;
    if (state.panel === 'status' || stream.state !== 'live') {
      refresh().catch(() => {});
    }
  }, 20000);
}

initTheme();
main();

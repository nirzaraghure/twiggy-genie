/* ==========================================================================
   Twiggy Genie — Genie web agent (vanilla JS, ES module, no build step)
   - Auth + profile editor
   - Streaming chat over POST /api/chat/messages (SSE)
   - Visible tool-call trace, live cart panel, live order timeline
   ========================================================================== */

// ------------------------------- Constants -------------------------------

const ALLERGENS = ['gluten', 'tree_nut', 'peanut', 'soy', 'dairy', 'egg', 'shellfish'];
const ALLERGEN_LABELS = {
  gluten: 'Gluten',
  tree_nut: 'Tree nuts',
  peanut: 'Peanut',
  soy: 'Soy',
  dairy: 'Dairy',
  egg: 'Egg',
  shellfish: 'Shellfish',
};
const DIETS = [
  ['veg', 'Vegetarian'],
  ['jain', 'Jain'],
  ['eggetarian', 'Eggetarian'],
  ['nonveg', 'Non-veg'],
];
const CITIES = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'];

const STATUS_FLOW = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
const STATUS_LABELS = {
  PLACED: 'Order placed',
  ACCEPTED: 'Restaurant accepted',
  PREPARING: 'Being prepared',
  OUT_FOR_DELIVERY: 'Out for delivery',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};
const STATUS_EMOJI = {
  PLACED: '🧾',
  ACCEPTED: '👨‍🍳',
  PREPARING: '🍳',
  OUT_FOR_DELIVERY: '🛵',
  DELIVERED: '🎉',
  CANCELLED: '✖️',
};
const TERMINAL_STATUSES = new Set(['DELIVERED', 'CANCELLED']);
const JOURNEY_STEPS = [
  { key: 'understanding', title: 'Understanding preferences', detail: 'Diet, allergens, budget and timing.' },
  { key: 'searching', title: 'Searching restaurants', detail: 'Checking availability and delivery ETA.' },
  { key: 'safety', title: 'Applying safety checks', detail: 'Dietary and allergen restrictions enforced by the backend.' },
  { key: 'cart', title: 'Cart prepared', detail: 'Matching dishes added to your cart.' },
  { key: 'preview', title: 'Order preview', detail: 'Restaurant, items, fee, total and ETA.' },
  { key: 'waiting', title: 'Waiting for confirmation', detail: 'No order has been placed yet.' },
  { key: 'placed', title: 'Order placed', detail: 'Your confirmation was accepted.' },
];

// -------------------------------- State ----------------------------------

const state = {
  token: localStorage.getItem('twiggy_token') || null,
  user: null,
  meta: null,
  sessions: [],
  currentSessionId: null,
  messages: [],
  cart: null,
  order: null,
  streaming: false,
  abort: null, // AbortController for the live chat stream
  orderAbort: null, // AbortController for the standalone order stream
  orderStreamId: null,
  history: [],
  voiceRec: null,
  recognizing: false,
  sessionsTimer: null,
  journeyActive: false,
  journeyCurrent: 'understanding',
  soundMuted: localStorage.getItem('twiggy_sound_muted') === 'true',
  audioContext: null,
  orderCountdownTimer: null,
};

// -------------------------------- Helpers --------------------------------

const $ = (id) => document.getElementById(id);

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmt(n) {
  return Number(n ?? 0).toLocaleString('en-IN');
}

function dietName(key) {
  return (DIETS.find(([k]) => k === key) || [key, key || '—'])[1];
}

function allergenName(key) {
  return ALLERGEN_LABELS[key] || key;
}

function initials(name) {
  const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
  return (parts.length ? parts[0][0] + (parts[1]?.[0] || '') : '?').toUpperCase();
}

function fmtTime(iso) {
  try {
    return new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function fmtWhen(iso) {
  try {
    const d = new Date(iso);
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    if (sameDay) return d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
    return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
  } catch {
    return '';
  }
}

function formatCountdown(iso) {
  const target = Date.parse(iso);
  if (!Number.isFinite(target)) return '';
  const remaining = target - Date.now();
  if (remaining <= 0) return 'Arriving now';
  const minutes = Math.floor(remaining / 60000);
  const seconds = Math.floor((remaining % 60000) / 1000);
  return `Arriving in ${minutes}:${String(seconds).padStart(2, '0')}`;
}

/** Small markdown subset: **bold**, `code`, newlines. Input is escaped first. */
function renderRich(text) {
  const escaped = esc(text);
  return escaped
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\n/g, '<br />');
}

function formatArgs(args) {
  if (args == null) return '';
  let s;
  try {
    s = JSON.stringify(args);
  } catch {
    s = String(args);
  }
  if (s === '{}' || s === 'undefined') return '()';
  return s.length > 96 ? s.slice(0, 95) + '…' : s;
}

function toast(message, ms = 3200) {
  const el = $('toast');
  el.textContent = message;
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), ms);
}

function pulseEl(el) {
  if (!el) return;
  el.classList.remove('pulse');
  // Force reflow so the animation restarts.
  void el.offsetWidth;
  el.classList.add('pulse');
}

function startJourney() {
  state.journeyActive = true;
  state.journeyCurrent = 'understanding';
  renderJourney();
}

function advanceJourney(key) {
  const currentIndex = JOURNEY_STEPS.findIndex((s) => s.key === state.journeyCurrent);
  const nextIndex = JOURNEY_STEPS.findIndex((s) => s.key === key);
  if (!state.journeyActive || nextIndex < 0 || nextIndex < currentIndex) return;
  state.journeyCurrent = key;
  renderJourney();
}

function renderJourney() {
  const panel = $('journey-panel');
  if (!panel) return;
  if (!state.journeyActive) {
    panel.classList.add('hidden');
    panel.innerHTML = '';
    return;
  }
  panel.classList.remove('hidden');
  const currentIndex = JOURNEY_STEPS.findIndex((s) => s.key === state.journeyCurrent);
  panel.innerHTML = `
    <div class="journey-head">
      <span class="journey-kicker">Transparent AI ordering journey</span>
      <strong>${esc(JOURNEY_STEPS[currentIndex]?.title || 'Genie is working')}</strong>
    </div>
    <div class="journey-steps">
      ${JOURNEY_STEPS.map((step, i) => {
        const done = i < currentIndex;
        const current = i === currentIndex;
        return `<div class="journey-step ${done ? 'done' : current ? 'current' : ''}">
          <span class="journey-dot">${done ? '✓' : current ? '●' : '○'}</span>
          <div><strong>${esc(step.title)}</strong><span>${esc(step.detail)}</span></div>
        </div>`;
      }).join('')}
    </div>`;
}

function syncSoundToggle() {
  const btn = $('sound-toggle-btn');
  if (!btn) return;
  btn.setAttribute('aria-pressed', state.soundMuted ? 'false' : 'true');
  btn.textContent = state.soundMuted ? '🔇' : '🔔';
  btn.title = state.soundMuted ? 'Turn order sounds on' : 'Mute order sounds';
}

function setSoundMuted(muted) {
  state.soundMuted = Boolean(muted);
  localStorage.setItem('twiggy_sound_muted', state.soundMuted ? 'true' : 'false');
  syncSoundToggle();
}

function ensureAudioContext() {
  if (state.soundMuted) return null;
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) return null;
  if (!state.audioContext) state.audioContext = new AudioContextClass();
  if (state.audioContext.state === 'suspended') void state.audioContext.resume();
  return state.audioContext;
}

function playTone(frequency, duration, delay = 0) {
  const ctx = ensureAudioContext();
  if (!ctx) return;
  const start = ctx.currentTime + delay;
  const oscillator = ctx.createOscillator();
  const gain = ctx.createGain();
  oscillator.type = 'sine';
  oscillator.frequency.setValueAtTime(frequency, start);
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(0.08, start + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
  oscillator.connect(gain);
  gain.connect(ctx.destination);
  oscillator.start(start);
  oscillator.stop(start + duration + 0.02);
}

function playOrderTone(status) {
  if (state.soundMuted) return;
  const tones = {
    PLACED: [[523, 0.16, 0], [659, 0.18, 0.14]],
    ACCEPTED: [[440, 0.12, 0], [523, 0.14, 0.12]],
    PREPARING: [[392, 0.12, 0], [523, 0.14, 0.12]],
    OUT_FOR_DELIVERY: [[523, 0.12, 0], [659, 0.12, 0.12], [784, 0.16, 0.24]],
    DELIVERED: [[523, 0.14, 0], [659, 0.14, 0.14], [784, 0.22, 0.28]],
    CANCELLED: [[330, 0.18, 0], [262, 0.22, 0.16]],
  };
  for (const [frequency, duration, delay] of tones[status] || []) playTone(frequency, duration, delay);
}

// --------------------------------- API -----------------------------------

function handleUnauthorized() {
  state.token = null;
  localStorage.removeItem('twiggy_token');
  abortChatStream();
  closeOrderStream();
  setStreaming(false);
  state.user = null;
  showAuth('Your session expired. Please log in again.');
}

async function api(path, { method = 'GET', body, auth = true } = {}) {
  const headers = {};
  if (auth && state.token) headers.Authorization = `Bearer ${state.token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  } catch {
    throw new Error('Network error — is the server running?');
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (res.status === 401 && auth) {
    const err = new Error(data?.error?.message || 'Unauthorized');
    err.status = 401;
    handleUnauthorized();
    throw err;
  }
  if (!res.ok) {
    const err = new Error(data?.error?.message || data?.message || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data || {};
}

// ----------------------------- SSE parsing -------------------------------

function parseFrame(frame, onEvent) {
  let event = 'message';
  const dataLines = [];
  for (const line of frame.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
  }
  if (!dataLines.length) return;
  const raw = dataLines.join('\n');
  let data = raw;
  try {
    data = JSON.parse(raw);
  } catch {
    /* keep raw string */
  }
  onEvent(event, data);
}

/** Read an SSE response until it ends or the signal aborts. Resolves when the stream closes. */
async function readSSE(response, onEvent, signal) {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const flush = () => {
    // Frames are separated by a blank line (\n\n or \r\n\r\n), possibly with comments in between.
    let m;
    while ((m = /\r?\n\r?\n/.exec(buf))) {
      const frame = buf.slice(0, m.index);
      buf = buf.slice(m.index + m[0].length);
      parseFrame(frame, onEvent);
    }
  };
  try {
    while (true) {
      if (signal?.aborted) break;
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      flush();
    }
    buf += decoder.decode();
    if (buf.trim()) flush();
  } catch (err) {
    if (err?.name !== 'AbortError' && !signal?.aborted) throw err;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
}

// ------------------------------ Auth screen ------------------------------

let authTab = 'login';

function setAuthTab(tab) {
  authTab = tab;
  $('tab-login').classList.toggle('active', tab === 'login');
  $('tab-signup').classList.toggle('active', tab === 'signup');
  $('login-form').classList.toggle('hidden', tab !== 'login');
  $('signup-form').classList.toggle('hidden', tab !== 'signup');
  $('login-error').classList.add('hidden');
  $('signup-error').classList.add('hidden');
}

function showAuth(message) {
  $('app').classList.add('hidden');
  $('profile-modal').classList.add('hidden');
  $('auth-screen').classList.remove('hidden');
  closeDrawers();
  setAuthTab(authTab || 'login');
  if (message) toast(message, 4200);
}

function showFormError(id, message) {
  const el = $(id);
  if (!message) {
    el.classList.add('hidden');
    el.textContent = '';
    return;
  }
  el.textContent = message;
  el.classList.remove('hidden');
}

async function onLoginSubmit(ev) {
  ev.preventDefault();
  showFormError('login-error', '');
  const email = $('login-email').value.trim();
  const password = $('login-password').value;
  const btn = ev.submitter || ev.target.querySelector('button[type="submit"]');
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/auth/login', { method: 'POST', body: { email, password }, auth: false });
    state.token = res.token;
    localStorage.setItem('twiggy_token', res.token);
    state.user = res.user;
    $('login-form').reset();
    await enterApp();
  } catch (err) {
    showFormError('login-error', err.message || 'Could not log in.');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function onSignupSubmit(ev) {
  ev.preventDefault();
  showFormError('signup-error', '');
  const budgetRaw = $('signup-budget').value;
  const budget = Number(budgetRaw);
  const payload = {
    name: $('signup-name').value.trim(),
    email: $('signup-email').value.trim(),
    password: $('signup-password').value,
    city: $('signup-city').value,
    address: $('signup-address').value.trim(),
    diet: $('signup-diet').value,
    allergens: checkedValues('signup-allergens'),
  };
  if (budgetRaw !== '' && Number.isFinite(budget) && budget > 0) payload.budget = budget;
  const btn = ev.submitter || ev.target.querySelector('button[type="submit"]');
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/auth/signup', { method: 'POST', body: payload, auth: false });
    state.token = res.token;
    localStorage.setItem('twiggy_token', res.token);
    state.user = res.user;
    $('signup-form').reset();
    await enterApp();
    toast(`Welcome, ${String(state.user.name || '').split(' ')[0]}! Genie is ready.`);
  } catch (err) {
    showFormError('signup-error', err.message || 'Could not create your account.');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function logout() {
  const token = state.token;
  abortChatStream();
  closeOrderStream();
  setStreaming(false);
  state.token = null;
  state.user = null;
  state.sessions = [];
  state.currentSessionId = null;
  state.messages = [];
  state.cart = null;
  state.order = null;
  localStorage.removeItem('twiggy_token');
  if (token) {
    try {
      await fetch('/api/auth/logout', { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    } catch {
      /* ignore */
    }
  }
  $('chat-feed').innerHTML = '';
  $('session-list').innerHTML = '';
  $('suggestions').innerHTML = '';
  showAuth();
}

// --------------------------- Selects & checkboxes -------------------------

function buildSelects() {
  for (const id of ['signup-city', 'profile-city']) {
    const sel = $(id);
    sel.innerHTML = CITIES.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  }
  for (const id of ['signup-diet', 'profile-diet']) {
    const sel = $(id);
    sel.innerHTML = DIETS.map(([k, label]) => `<option value="${esc(k)}">${esc(label)}</option>`).join('');
  }
  $('signup-allergens').innerHTML = allergenChecksHtml('signup');
  $('profile-allergens').innerHTML = allergenChecksHtml('profile');
  setChecked('signup-allergens', []);
}

function allergenChecksHtml(prefix) {
  return ALLERGENS.map(
    (a) => `<label class="check"><input type="checkbox" id="${prefix}-allergen-${a}" value="${a}" /> ${esc(allergenName(a))}</label>`,
  ).join('');
}

function setChecked(containerId, values) {
  const set = new Set(values || []);
  for (const box of $(containerId).querySelectorAll('input[type="checkbox"]')) {
    box.checked = set.has(box.value);
  }
}

function checkedValues(containerId) {
  return [...$(containerId).querySelectorAll('input[type="checkbox"]:checked')].map((b) => b.value);
}

// ------------------------------ App boot ---------------------------------

async function bootWithToken() {
  if (!state.token) {
    showAuth();
    return;
  }
  try {
    const me = await api('/api/me');
    state.user = me.user;
    await enterApp();
  } catch (err) {
    if (!state.token) return; // 401 already sent us to the auth screen
    console.error(err);
    showAuth(err.message || 'Could not reach the server.');
  }
}

async function enterApp() {
  $('auth-screen').classList.add('hidden');
  $('app').classList.remove('hidden');
  renderProfile();
  await Promise.all([loadMeta(), loadSessions(), loadCart(false)]);
  if (state.sessions.length > 0) {
    await selectSession(state.sessions[0].id);
  } else {
    startBlankConversation();
  }
  setTimeout(() => $('composer-input').focus(), 50);
}

async function loadMeta() {
  try {
    const meta = await api('/api/chat/meta');
    state.meta = meta;
    const pill = $('agent-pill');
    if (meta.agent === 'llm') {
      pill.className = 'agent-pill llm';
      pill.textContent = `LLM agent · ${meta.provider || 'llm'}/${meta.model || 'model'}`;
      pill.title = 'LLM plans the conversation and calls the Twiggy MCP tools; confirmations are still gated in code.';
    } else if (meta.agent_mode === 'llm' && !meta.llm_configured) {
      pill.className = 'agent-pill';
      pill.textContent = 'Deterministic planner · fallback (no LLM key configured)';
      pill.title = 'AGENT_MODE=llm but no provider key is set — using the built-in deterministic planner.';
    } else {
      pill.className = 'agent-pill';
      pill.textContent = 'Deterministic planner · keyless';
      pill.title = 'Built-in NLU + planner. Same MCP tools, same server-side guardrails — no API key required.';
    }
  } catch (err) {
    $('agent-pill').textContent = 'Agent status unavailable';
  }
}

// ------------------------------ Profile UI -------------------------------

function renderProfile() {
  const u = state.user;
  if (!u) return;
  $('user-card').innerHTML = `
    <span class="avatar-circle">${esc(initials(u.name))}</span>
    <div style="min-width:0">
      <div class="user-name">${esc(u.name)}</div>
      <div class="user-meta">${esc(dietName(u.diet))} · ${esc(u.city)}</div>
    </div>`;

  const chips = [];
  chips.push(`<span class="pchip diet">${esc(dietName(u.diet))}</span>`);
  const allergens = u.allergens || [];
  if (allergens.length) {
    for (const a of allergens) chips.push(`<span class="pchip allergen">no ${esc(allergenName(a))}</span>`);
  } else {
    chips.push('<span class="pchip">no listed allergens</span>');
  }
  if (u.budget) chips.push(`<span class="pchip budget">usual budget ~₹${fmt(u.budget)}</span>`);
  if (u.address) chips.push(`<span class="pchip address">📍 ${esc(u.address)}</span>`);

  $('profile-summary').innerHTML = `
    <div class="profile-name">${esc(u.name)}</div>
    <div class="profile-city">${esc(u.city)}${u.lat != null && u.lng != null ? '' : ' · using city centre for ETA'}</div>
    <div class="profile-chips">${chips.join('')}</div>
    <div class="profile-foot">Diet and allergens are hard constraints enforced by the server on every cart and order — not just by the AI.</div>`;
}

function openProfileModal() {
  const u = state.user;
  if (!u) return;
  showFormError('profile-error', '');
  $('profile-name').value = u.name || '';
  $('profile-city').value = u.city || CITIES[0];
  $('profile-address').value = u.address || '';
  $('profile-diet').value = u.diet || 'veg';
  $('profile-budget').value = u.budget || '';
  setChecked('profile-allergens', u.allergens || []);
  $('profile-modal').classList.remove('hidden');
  setTimeout(() => $('profile-name').focus(), 30);
}

function closeProfileModal() {
  $('profile-modal').classList.add('hidden');
}

async function onProfileSubmit(ev) {
  ev.preventDefault();
  showFormError('profile-error', '');
  const budgetRaw = $('profile-budget').value;
  const budget = Number(budgetRaw);
  const payload = {
    name: $('profile-name').value.trim(),
    city: $('profile-city').value,
    address: $('profile-address').value.trim(),
    diet: $('profile-diet').value,
    allergens: checkedValues('profile-allergens'),
  };
  if (budgetRaw !== '' && Number.isFinite(budget) && budget > 0) payload.budget = budget;
  const btn = ev.submitter || ev.target.querySelector('button[type="submit"]');
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/me', { method: 'PATCH', body: payload });
    state.user = res.user;
    renderProfile();
    closeProfileModal();
    const removed = res.cart_removed || [];
    if (removed.length) {
      toast(
        `Profile saved. Removed from cart: ${removed.map((r) => r.name || r.dish_id).join(', ')} — no longer fits your profile.`,
        5200,
      );
      await loadCart(true);
    } else {
      toast('Profile saved');
    }
  } catch (err) {
    showFormError('profile-error', err.message || 'Could not save profile.');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ----------------------------- Sessions ----------------------------------

async function loadSessions() {
  try {
    const res = await api('/api/chat/sessions');
    state.sessions = res.sessions || [];
    renderSessions();
    updateChatTitle();
  } catch (err) {
    if (state.token) console.warn('sessions:', err.message);
  }
}

function scheduleSessionsRefresh() {
  clearTimeout(state.sessionsTimer);
  state.sessionsTimer = setTimeout(() => loadSessions(), 250);
}

function renderSessions() {
  const list = $('session-list');
  if (!state.sessions.length) {
    list.innerHTML = '<div class="session-empty">No conversations yet. Ask Genie for something tasty.</div>';
    return;
  }
  list.innerHTML = state.sessions
    .map((s) => {
      const active = s.id === state.currentSessionId ? ' active' : '';
      const count = s.message_count != null ? `${s.message_count} msg${s.message_count === 1 ? '' : 's'} · ` : '';
      return `<div class="session-item${active}" data-id="${esc(s.id)}" role="button" tabindex="0">
          <div class="session-item-main">
            <div class="session-title">${esc(s.title || 'Conversation')}</div>
            <div class="session-meta">${count}${esc(fmtWhen(s.updated_at || s.created_at))}</div>
          </div>
          <button type="button" class="session-del" data-del="${esc(s.id)}" title="Delete conversation" aria-label="Delete conversation">✕</button>
        </div>`;
    })
    .join('');
}

function updateChatTitle() {
  const s = state.sessions.find((x) => x.id === state.currentSessionId);
  $('chat-title').textContent = s?.title || (state.currentSessionId ? 'Conversation' : 'New chat');
}

async function onSessionListClick(ev) {
  const del = ev.target.closest('[data-del]');
  if (del) {
    ev.stopPropagation();
    await deleteSession(del.dataset.del);
    return;
  }
  const item = ev.target.closest('.session-item');
  if (item) await selectSession(item.dataset.id);
}

async function onSessionListKey(ev) {
  if (ev.key !== 'Enter' && ev.key !== ' ') return;
  const item = ev.target.closest('.session-item');
  if (item) {
    ev.preventDefault();
    await selectSession(item.dataset.id);
  }
}

async function deleteSession(id) {
  try {
    await api(`/api/chat/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
    state.sessions = state.sessions.filter((s) => s.id !== id);
    if (state.currentSessionId === id) {
      abortChatStream();
      closeOrderStream();
      setStreaming(false);
      state.currentSessionId = null;
      state.messages = [];
      startBlankConversation();
    } else {
      renderSessions();
      updateChatTitle();
    }
    toast('Conversation deleted');
  } catch (err) {
    toast(err.message || 'Could not delete conversation.');
  }
}

async function selectSession(id) {
  if (state.currentSessionId === id && state.messages.length > 0) {
    closeDrawers();
    return;
  }
  abortChatStream();
  closeOrderStream();
  setStreaming(false);
  closeDrawers();
  try {
    const data = await api(`/api/chat/sessions/${encodeURIComponent(id)}`);
    state.currentSessionId = id;
    state.messages = (data.messages || []).map((m) => ({
      id: m.id,
      role: m.role,
      content: m.content,
      meta: m.meta || {},
    }));
    state.order = data.latest_order || null;
    clearSuggestions();
    renderSessions();
    updateChatTitle();
    renderFeed();
    await loadCart(false);
    renderOrder();
    if (state.order) ensureOrderStream(state.order);
    const lastAssistant = [...state.messages].reverse().find((m) => m.role === 'assistant');
    renderSuggestions(lastAssistant?.meta?.suggestions || []);
    scrollToBottom(true);
  } catch (err) {
    if (state.token) toast(err.message || 'Could not load that conversation.');
  }
}

function newChat() {
  abortChatStream();
  closeOrderStream();
  setStreaming(false);
  state.currentSessionId = null;
  state.messages = [];
  clearSuggestions();
  closeDrawers();
  renderSessions();
  updateChatTitle();
  startBlankConversation();
  $('composer-input').focus();
}

function startBlankConversation() {
  const feed = $('chat-feed');
  feed.innerHTML = '';
  feed.classList.add('has-welcome');
  renderWelcome();
  updateChatTitle();
}

// ------------------------------- Feed UI ---------------------------------

function scrollToBottom(force = false) {
  const feed = $('chat-feed');
  const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 220;
  if (force || nearBottom) feed.scrollTop = feed.scrollHeight;
}

function renderWelcome() {
  const feed = $('chat-feed');
  const u = state.user || {};
  const first = String(u.name || '').split(' ')[0] || 'there';
  const allergens = u.allergens || [];
  const guard = allergens.length ? ` and keep everything free of ${allergens.map((a) => allergenName(a).toLowerCase()).join(', ')}` : '';
  const lightExample = u.diet === 'veg' || u.diet === 'jain' ? 'A light jain lunch' : 'A light veg meal';
  const examples = [
    ['Something spicy under ₹300', 'Budget + spice, filtered for your diet'],
    [lightExample, 'Respects jain-friendly preferences when possible'],
    ['A dessert under ₹150', 'Desserts checked against your allergens'],
    ['Order my usual', 'Reorders the dish you love most'],
    ['Paneer curry for two', 'Serves 2 and compares restaurants'],
    ['Track my order', 'Live status pushed into this chat'],
  ];
  feed.innerHTML = `
    <div class="welcome">
      <div class="welcome-mark">🧞</div>
      <h2>Hey ${esc(first)}, what are you craving?</h2>
      <p>
        I'm Genie. I'll search real restaurants in <strong>${esc(u.city || 'your city')}</strong>, respect your
        <strong>${esc(dietName(u.diet).toLowerCase())}</strong> diet${esc(guard)}, show a preview and only place an order
        after you say <strong>yes</strong>. Every tool call happens over MCP.
      </p>
      <div class="example-grid">
        ${examples
          .map(
            ([text, sub]) =>
              `<button type="button" class="example-btn" data-text="${esc(text)}"><strong>${esc(text)}</strong><span>${esc(sub)}</span></button>`,
          )
          .join('')}
      </div>
    </div>`;
  feed.querySelectorAll('.example-btn').forEach((btn) => {
    btn.addEventListener('click', () => sendMessage(btn.dataset.text));
  });
}

function removeWelcome() {
  const feed = $('chat-feed');
  feed.classList.remove('has-welcome');
  const w = feed.querySelector('.welcome');
  if (w) w.remove();
}

function renderFeed() {
  const feed = $('chat-feed');
  feed.innerHTML = '';
  feed.classList.remove('has-welcome');
  if (!state.messages.length) {
    feed.classList.add('has-welcome');
    renderWelcome();
    return;
  }
  for (const msg of state.messages) {
    if (msg.role === 'user') appendUserMessage(msg);
    else appendAssistantMessage(msg);
  }
}

function appendUserMessage(msg) {
  const feed = $('chat-feed');
  const row = document.createElement('div');
  row.className = 'msg-row user';
  const av = document.createElement('div');
  av.className = 'avatar';
  av.textContent = initials(state.user?.name || 'You');
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  const txt = document.createElement('div');
  txt.className = 'msg-text';
  txt.innerHTML = renderRich(msg.content || '');
  bubble.append(txt);
  row.append(av, bubble);
  feed.append(row);
  return row;
}

function metaPills(meta) {
  if (!meta) return '';
  const pills = [];
  const calls = meta.tool_calls || [];
  if (meta.agent === 'llm') {
    pills.push(
      `<span class="meta-pill" title="LLM agent — calls Twiggy MCP tools; confirmations are gated in code">✨ LLM${meta.model ? ' · ' + esc(meta.model) : ''}</span>`,
    );
  } else {
    pills.push(
      `<span class="meta-pill" title="Keyless deterministic planner — calls the same Twiggy MCP tools">⚙️ Deterministic planner</span>`,
    );
  }
  if (meta.fallback) {
    pills.push(`<span class="meta-pill fallback" title="${esc(meta.fallbackReason || 'LLM call failed')}">fallback</span>`);
  }
  if (calls.length) pills.push(`<span class="meta-pill">${calls.length} tool call${calls.length === 1 ? '' : 's'}</span>`);
  if (meta.latency_ms != null) pills.push(`<span class="meta-pill">${Math.round(meta.latency_ms)} ms</span>`);
  const toks = meta.usage?.total_tokens || 0;
  if (toks > 0) pills.push(`<span class="meta-pill">${fmt(toks)} tokens</span>`);
  if (meta.cost_usd > 0) pills.push(`<span class="meta-pill">$${Number(meta.cost_usd).toFixed(5)}</span>`);
  return pills.join('');
}

function traceItemHtml(call) {
  const status = call.ok === undefined ? 'pending' : call.ok ? 'ok' : 'bad';
  const icon = status === 'pending' ? '…' : status === 'ok' ? '✓' : '✗';
  const time = call.duration_ms != null ? `${call.duration_ms} ms` : status === 'pending' ? 'running…' : '';
  let summary = '';
  if (status !== 'pending') {
    const code = call.code ? `${call.code}: ` : '';
    summary = call.message || call.summary || '';
    summary = code + summary;
  }
  return `<div class="trace-item ${status}">
      <span class="trace-icon">${icon}</span>
      <span class="trace-name">${esc(call.name || '')}</span>
      <span class="trace-args">${esc(formatArgs(call.args))}</span>
      <span class="trace-time">${esc(time)}</span>
      <div class="trace-summary">${esc(summary)}</div>
    </div>`;
}

function buildTraceEl(toolCalls) {
  const details = document.createElement('details');
  details.className = 'trace';
  details.open = true;
  details.innerHTML = `<summary>Tool calls <span class="trace-count">(${toolCalls.length})</span></summary><div class="trace-list"></div>`;
  details.querySelector('.trace-list').innerHTML = toolCalls.map(traceItemHtml).join('');
  return details;
}

function appendAssistantMessage(msg) {
  const feed = $('chat-feed');
  const row = document.createElement('div');
  row.className = 'msg-row assistant';
  if (msg.meta?.error) row.classList.add('error');
  const av = document.createElement('div');
  av.className = 'avatar';
  av.textContent = '🧞';
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  const txt = document.createElement('div');
  txt.className = 'msg-text';
  txt.innerHTML = renderRich(msg.content || '');
  bubble.append(txt);
  const calls = msg.meta?.tool_calls || [];
  if (calls.length) {
    const extra = document.createElement('div');
    extra.className = 'msg-extra';
    extra.append(buildTraceEl(calls));
    bubble.append(extra);
  }
  const pills = metaPills(msg.meta);
  if (pills) {
    const footer = document.createElement('div');
    footer.className = 'msg-footer';
    footer.innerHTML = pills;
    bubble.append(footer);
  }
  row.append(av, bubble);
  feed.append(row);
  return row;
}

/** Live assistant bubble supporting streaming tokens and tool-call trace updates. */
function createAssistantBubble() {
  const feed = $('chat-feed');
  const row = document.createElement('div');
  row.className = 'msg-row assistant streaming';
  row.innerHTML = `
    <div class="avatar">🧞</div>
    <div class="bubble">
      <div class="typing"><span></span><span></span><span></span></div>
      <div class="msg-text"></div>
      <div class="msg-extra"></div>
      <div class="msg-footer"></div>
    </div>`;
  feed.append(row);

  const bubble = row.querySelector('.bubble');
  const typingEl = row.querySelector('.typing');
  const textEl = row.querySelector('.msg-text');
  const extraEl = row.querySelector('.msg-extra');
  const footerEl = row.querySelector('.msg-footer');
  const traceElRef = { el: null };

  const api = {
    text: '',
    toolCalls: [],
    hideTyping() {
      if (typingEl && typingEl.parentNode) typingEl.remove();
    },
    renderTrace() {
      if (!traceElRef.el) {
        traceElRef.el = document.createElement('details');
        traceElRef.el.className = 'trace';
        traceElRef.el.open = true;
        traceElRef.el.innerHTML = '<summary>Tool calls <span class="trace-count"></span></summary><div class="trace-list"></div>';
        extraEl.append(traceElRef.el);
      }
      traceElRef.el.querySelector('.trace-count').textContent = `(${api.toolCalls.length})`;
      traceElRef.el.querySelector('.trace-list').innerHTML = api.toolCalls.map(traceItemHtml).join('');
    },
    appendToken(t) {
      api.hideTyping();
      api.text += t;
      textEl.innerHTML = renderRich(api.text);
    },
    addToolCall(ev) {
      api.hideTyping();
      api.toolCalls.push({
        id: ev.id || `call_${api.toolCalls.length}`,
        name: ev.name || 'tool',
        args: ev.args,
        ok: undefined,
      });
      api.renderTrace();
    },
    resolveToolCall(ev) {
      api.hideTyping();
      let call = api.toolCalls.find((c) => c.id === ev.id);
      if (!call) {
        call = { id: ev.id || `call_${api.toolCalls.length}`, name: ev.name || 'tool', args: ev.args };
        api.toolCalls.push(call);
      }
      call.ok = ev.ok !== false;
      call.code = ev.code;
      call.message = ev.message;
      call.duration_ms = ev.duration_ms;
      api.renderTrace();
    },
    setError(message) {
      api.hideTyping();
      api.text += (api.text ? '\n\n' : '') + '⚠️ ' + message;
      textEl.innerHTML = renderRich(api.text);
      row.classList.add('error');
      row.classList.remove('streaming');
      footerEl.innerHTML = '';
    },
    finish(data) {
      api.hideTyping();
      api.text = data.reply || api.text;
      textEl.innerHTML = renderRich(api.text);
      const calls = data.tool_calls || [];
      if (calls.length) {
        api.toolCalls = calls.map((c) => ({ ...c }));
        api.renderTrace();
      }
      const pills = metaPills(data);
      footerEl.innerHTML = pills;
      row.classList.remove('streaming');
    },
    stopTyping() {
      api.hideTyping();
      row.classList.remove('streaming');
    },
  };
  return api;
}

function addOrderNotice(order) {
  const feed = $('chat-feed');
  if (feed.querySelector('.welcome')) return;
  const status = order.status;
  const cls = status === 'DELIVERED' ? 'terminal' : status === 'CANCELLED' ? 'cancelled' : '';
  const el = document.createElement('div');
  el.className = `order-notice ${cls}`;
  const emoji = STATUS_EMOJI[status] || '📦';
  const label = order.status_label || STATUS_LABELS[status] || status;
  const rest = order.restaurant?.name ? ` from ${esc(order.restaurant.name)}` : '';
  let extra = '';
  if (status === 'DELIVERED') extra = ' — enjoy your meal!';
  else if (status === 'CANCELLED') extra = ' — no charges applied.';
  else if (status === 'OUT_FOR_DELIVERY' && order.eta_minutes != null) extra = ` — arriving in about ${order.eta_minutes} min.`;
  else if (order.eta_minutes != null) extra = ` — ETA ~${order.eta_minutes} min.`;
  el.innerHTML = `${emoji} Order <strong>${esc(order.id)}</strong>${rest} is now <strong>${esc(label)}</strong>${extra}`;
  // Insert before suggestions is overkill; just append to the feed.
  feed.append(el);
  if (feed.scrollHeight - feed.scrollTop - feed.clientHeight < 260) scrollToBottom(true);
}

// ------------------------------ Suggestions -------------------------------

function renderSuggestions(list) {
  const box = $('suggestions');
  const items = (list || []).filter(Boolean).slice(0, 6);
  box.innerHTML = items.map((t) => `<button type="button" class="chip" data-text="${esc(t)}">${esc(t)}</button>`).join('');
}

function clearSuggestions() {
  $('suggestions').innerHTML = '';
}

// ------------------------------- Streaming --------------------------------

function setStreaming(on) {
  state.streaming = on;
  $('send-btn').classList.toggle('hidden', on);
  $('send-btn').disabled = on;
  $('stop-btn').classList.toggle('hidden', !on);
}

function abortChatStream() {
  if (state.abort) {
    try {
      state.abort.abort();
    } catch {
      /* ignore */
    }
    state.abort = null;
  }
}

function autoGrow() {
  const input = $('composer-input');
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 150) + 'px';
}

async function sendMessage(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text || state.streaming || !state.token) return;
  abortChatStream();
  closeOrderStream();
  removeWelcome();
  clearSuggestions();
  startJourney();
  ensureAudioContext();
  const feed = $('chat-feed');
  feed.classList.remove('has-welcome');

  const userMsg = { role: 'user', content: text };
  state.messages.push(userMsg);
  appendUserMessage(userMsg);
  scrollToBottom(true);

  const input = $('composer-input');
  input.value = '';
  autoGrow();

  const bubble = createAssistantBubble();
  scrollToBottom(true);
  setStreaming(true);

  const controller = new AbortController();
  state.abort = controller;
  let finished = false;

  try {
    const res = await fetch('/api/chat/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: `Bearer ${state.token}`,
      },
      body: JSON.stringify({ message: text, session_id: state.currentSessionId || undefined }),
      signal: controller.signal,
    });

    if (res.status === 401) {
      handleUnauthorized();
      bubble.setError('Your session expired. Please log in again.');
      return;
    }

    if (!res.ok || !res.body) {
      let msg = `Request failed (${res.status})`;
      try {
        const j = JSON.parse(await res.text());
        msg = j?.error?.message || j?.message || msg;
      } catch {
        /* ignore */
      }
      bubble.setError(msg);
      state.messages.push({ role: 'assistant', content: `⚠️ ${msg}`, meta: { error: true } });
      return;
    }

    await readSSE(
      res,
      (event, data) => {
        switch (event) {
          case 'start': {
            if (data.session_id && data.session_id !== state.currentSessionId) {
              state.currentSessionId = data.session_id;
              updateChatTitle();
            }
            scheduleSessionsRefresh();
            startJourney();
            break;
          }
          case 'token': {
            bubble.appendToken(data.text || '');
            scrollToBottom();
            break;
          }
          case 'tool_call': {
            bubble.addToolCall(data);
            if (['search_restaurants', 'get_menu'].includes(data.name)) advanceJourney('searching');
            else if (['add_to_cart', 'update_cart_item', 'clear_cart'].includes(data.name)) advanceJourney('safety');
            else if (data.name === 'preview_order') advanceJourney('preview');
            else if (data.name === 'place_order') advanceJourney('placed');
            scrollToBottom();
            break;
          }
          case 'tool_result': {
            bubble.resolveToolCall(data);
            if (data.name === 'search_restaurants' && data.ok) advanceJourney('safety');
            else if (['add_to_cart', 'update_cart_item', 'clear_cart'].includes(data.name) && data.ok) advanceJourney('cart');
            else if (data.name === 'preview_order' && data.ok) advanceJourney('waiting');
            else if (data.name === 'place_order' && data.ok) advanceJourney('placed');
            break;
          }
          case 'cart': {
            state.cart = data;
            renderCart(true);
            break;
          }
          case 'order': {
            if (state.order && state.order.id === data.id) {
              handleOrderEvent(data);
            } else {
              state.order = data;
              renderOrder(true);
              ensureOrderStream(data);
            }
            break;
          }
          case 'order_update': {
            handleOrderEvent(data);
            break;
          }
          case 'done': {
            finished = true;
            if (data.session_id) state.currentSessionId = data.session_id;
            bubble.finish(data);
            if (data.order) advanceJourney('placed');
            else if (data.pending?.type === 'confirm_order') advanceJourney('waiting');
            setStreaming(false);
            if (data.cart) {
              state.cart = data.cart;
              renderCart(false);
            }
            if (data.order) {
              if (state.order?.id !== data.order.id) {
                state.order = data.order;
                renderOrder(true);
              }
              ensureOrderStream(data.order);
            }
            state.messages.push({
              role: 'assistant',
              content: data.reply || '',
              meta: {
                session_id: data.session_id,
                agent: data.agent,
                model: data.model,
                fallback: data.fallback,
                fallbackReason: data.fallbackReason,
                tool_calls: data.tool_calls || [],
                latency_ms: data.latency_ms,
                usage: data.usage,
                cost_usd: data.cost_usd,
                pending: data.pending,
                suggestions: data.suggestions || [],
              },
            });
            renderSuggestions(data.suggestions || []);
            scheduleSessionsRefresh();
            scrollToBottom();
            break;
          }
          case 'error': {
            const msg = data?.message || 'Something went wrong while talking to Genie.';
            bubble.setError(msg);
            state.messages.push({ role: 'assistant', content: `⚠️ ${msg}`, meta: { error: true } });
            setStreaming(false);
            break;
          }
          default:
            break;
        }
      },
      controller.signal,
    );

    if (!finished && !controller.signal.aborted && state.abort === controller) {
      bubble.setError('The connection closed before Genie finished. Please try again.');
    }
  } catch (err) {
    if (err?.name !== 'AbortError' && !controller.signal.aborted) {
      const msg = err?.message || 'Network error. Please try again.';
      bubble.setError(msg);
      state.messages.push({ role: 'assistant', content: `⚠️ ${msg}`, meta: { error: true } });
    }
  } finally {
    bubble.stopTyping();
    if (state.abort === controller) {
      if (state.streaming) setStreaming(false);
      // If the turn completed, keep reading in the background for live order_update pushes.
      // If it was aborted, clear the controller.
      if (controller.signal.aborted) state.abort = null;
    }
    scrollToBottom();
  }
}

function stopStreaming() {
  abortChatStream();
  setStreaming(false);
}

// -------------------------------- Cart UI ---------------------------------

async function loadCart(pulse) {
  try {
    const res = await api('/api/cart');
    state.cart = res.cart ?? null;
    renderCart(!!pulse);
  } catch (err) {
    if (state.token) console.warn('cart:', err.message);
  }
}

function renderCart(pulse = false) {
  const body = $('cart-body');
  const badge = $('cart-badge');
  const cart = state.cart;
  if (!cart || !cart.items || cart.items.length === 0) {
    badge.textContent = '';
    body.innerHTML = '<p class="muted">Your cart is empty. Ask Genie to find something safe and tasty — previews appear here before anything is ordered.</p>';
    if (pulse) pulseEl($('cart-panel'));
    return;
  }
  const count = cart.items.reduce((n, i) => n + (i.quantity || 0), 0);
  badge.textContent = `${count} item${count === 1 ? '' : 's'}`;
  const vegDot = (v) => (v === 'veg' ? '🟢' : v === 'egg' ? '🟡' : '🔴');
  const items = cart.items
    .map((i) => {
      const meta = [i.veg_type ? `${vegDot(i.veg_type)} ${i.veg_type === 'veg' ? 'veg' : i.veg_type === 'egg' ? 'egg' : 'non-veg'}` : '', `₹${fmt(i.unit_price)} each`];
      if (i.spice_level >= 3) meta.push(`🌶️${'🌶️'.repeat(Math.max(0, i.spice_level - 1))}`);
      if (i.prep_minutes != null) meta.push(`prep ~${i.prep_minutes} min`);
      return `<div class="cart-item" data-id="${esc(i.dish_id)}">
          <div class="cart-item-main">
            <div class="cart-item-name">${esc(i.name)}</div>
            <div class="cart-item-meta">${esc(meta.filter(Boolean).join(' · '))}</div>
          </div>
          <div class="qty">
            <button type="button" class="qty-btn" data-act="dec" aria-label="Decrease quantity of ${esc(i.name)}">−</button>
            <span>${i.quantity}</span>
            <button type="button" class="qty-btn" data-act="inc" aria-label="Increase quantity of ${esc(i.name)}">+</button>
          </div>
          <div class="cart-line">₹${fmt(i.line_total)}</div>
        </div>`;
    })
    .join('');
  const warnings = (cart.warnings || []).map((w) => `<div>⚠️ ${esc(w)}</div>`).join('');
  const eta = cart.eta_minutes != null ? `⏱ ETA ~${cart.eta_minutes} min` : '';
  const hv = cart.high_value ? ' · <span class="warn">above ₹2,000 — needs extra confirmation</span>' : '';
  const user = state.user || {};
  const profileAllergens = Array.from(new Set(user.allergens || []));
  const cartAllergens = Array.from(new Set(cart.items.flatMap((i) => i.allergens || [])));
  const allergenConflict = profileAllergens.some((a) => cartAllergens.includes(a));
  const dietCheck = cart.items.every((i) => {
    if (user.diet === 'veg') return i.veg_type === 'veg';
    if (user.diet === 'jain') return i.veg_type === 'veg' && i.jain_friendly === true;
    if (user.diet === 'eggetarian') return i.veg_type !== 'nonveg';
    return true;
  });
  const safetyStatus = dietCheck && !allergenConflict ? 'Safe for your profile' : 'Needs review';
  const safetyTone = dietCheck && !allergenConflict ? 'safe' : 'review';
  const allergenText = profileAllergens.length ? profileAllergens.map(allergenName).join(', ') : 'none';
  const budgetText = user.budget != null ? `₹${fmt(user.budget)} usual budget` : 'no usual budget set';
  body.innerHTML = `
    <div class="cart-rest">📍 ${esc(cart.restaurant?.name || '')} <span class="muted">· ${esc(cart.restaurant?.cuisine || '')}${cart.restaurant?.city ? ' · ' + esc(cart.restaurant.city) : ''}</span></div>
    <div class="safety-receipt ${safetyTone}">
      <div class="safety-title"><span>🛡️ Safety receipt</span><strong>${esc(safetyStatus)}</strong></div>
      <div class="safety-grid">
        <span>Diet</span><strong>${esc(dietName(user.diet))}</strong>
        <span>Allergens checked</span><strong>${esc(allergenText)}</strong>
        <span>Budget</span><strong>${esc(budgetText)}</strong>
      </div>
      <div class="safety-note">Checked by server-side guardrails before this cart was shown.</div>
    </div>
    ${items}
    <div class="cart-total"><span>Subtotal <small>(no hidden fees)</small></span><strong>₹${fmt(cart.total)}</strong></div>
    <div class="cart-foot">${eta}${hv}</div>
    ${warnings ? `<div class="cart-warnings">${warnings}</div>` : ''}
    <div class="cart-actions"><button type="button" class="btn btn-ghost btn-sm" id="cart-clear-btn">Clear cart</button></div>`;
  if (pulse) pulseEl($('cart-panel'));
}

async function onCartClick(ev) {
  const clearBtn = ev.target.closest('#cart-clear-btn');
  if (clearBtn) {
    clearBtn.disabled = true;
    try {
      const res = await api('/api/cart', { method: 'DELETE' });
      state.cart = res.cart ?? null;
      renderCart(true);
      toast('Cart cleared');
      if (res.pending_invalidated) clearSuggestions();
    } catch (err) {
      toast(err.message || 'Could not clear the cart.');
    }
    return;
  }
  const btn = ev.target.closest('.qty-btn');
  if (!btn || !state.cart) return;
  const row = btn.closest('.cart-item');
  const dishId = row?.dataset.id;
  const item = (state.cart.items || []).find((i) => i.dish_id === dishId);
  if (!item) return;
  const nextQty = btn.dataset.act === 'inc' ? item.quantity + 1 : item.quantity - 1;
  btn.disabled = true;
  try {
    const res = await api(`/api/cart/items/${encodeURIComponent(dishId)}`, { method: 'PATCH', body: { quantity: nextQty } });
    state.cart = res.cart ?? null;
    renderCart(true);
  } catch (err) {
    toast(err.message || 'Could not update the cart.');
    btn.disabled = false;
  }
}

// ------------------------------- Order UI ---------------------------------

function renderOrder(pulse = false) {
  const body = $('order-body');
  const badge = $('order-badge');
  const o = state.order;
  if (!o) {
    badge.textContent = '';
    body.innerHTML = '<p class="muted">No orders yet. When you place one, its live status is pushed here and into the chat.</p>';
    return;
  }
  const cancelled = o.status === 'CANCELLED';
  const idx = STATUS_FLOW.indexOf(o.status);
  const timeline = o.timeline || [];
  if (o.status_label) badge.textContent = o.status_label;
  else badge.textContent = '';

  const steps = STATUS_FLOW.map((s, i) => {
    let cls = 'todo';
    if (!cancelled) cls = i < idx ? 'done' : i === idx ? 'current' : 'todo';
    else cls = i <= idx ? 'done' : 'todo';
    const at = timeline.find((e) => e.status === s)?.at;
    const dot = cls === 'done' ? '✓' : cls === 'current' ? '●' : '○';
    const showTime = at && cls !== 'todo';
    const label = s === 'ACCEPTED' && o.status === 'ACCEPTED' && o.auto_accepted ? `${STATUS_LABELS[s]} (auto)` : STATUS_LABELS[s];
    return `<li class="step ${cls}"><span class="step-dot">${dot}</span><div><div class="step-label">${esc(label)}</div>${showTime ? `<div class="step-time">${esc(fmtTime(at))}</div>` : ''}</div></li>`;
  }).join('');

  const items = (o.items || [])
    .map((i) => `<div class="order-item"><span>${i.quantity} × ${esc(i.name)}</span><span>₹${fmt(i.line_total)}</span></div>`)
    .join('');
  const active = !cancelled && o.status !== 'DELIVERED';
  const canUpdate = active && o.status !== 'OUT_FOR_DELIVERY';
  const statusKey = String(o.status || '').toLowerCase();
  const label = o.status_label || STATUS_LABELS[o.status] || o.status;
  const progressPct = cancelled || idx < 0 ? 0 : Math.round((idx / (STATUS_FLOW.length - 1)) * 100);
  const bikeClass = o.status === 'OUT_FOR_DELIVERY' ? 'moving' : o.status === 'DELIVERED' ? 'arrived' : '';
  const progress = cancelled
    ? ''
    : `<div class="order-progress ${statusKey}">
         <div class="order-progress-track"><span style="width:${progressPct}%"></span><b class="delivery-bike ${bikeClass}" style="--bike-position:${progressPct}%">🛵</b></div>
       </div>`;
  const deliverySuccess = o.status === 'DELIVERED' ? '<div class="delivery-success">🎉 Delivered successfully</div>' : '';

  body.innerHTML = `
    <div class="order-head">
      <div>
        <div class="order-id">${esc(o.id)}</div>
        <div class="muted">${esc(o.restaurant?.name || '')}${o.restaurant?.cuisine ? ' · ' + esc(o.restaurant.cuisine) : ''}</div>
      </div>
      <span class="status-badge status-${esc(statusKey)}">${STATUS_EMOJI[o.status] || '📦'} ${esc(label)}</span>
    </div>
    <div class="order-items">${items}</div>
    <div class="order-total"><span>Total <small class="muted">(cash on delivery)</small></span><strong>₹${fmt(o.total)}</strong></div>
    ${
      cancelled
        ? `<div class="order-cancelled">This order was cancelled.${o.cancel_reason ? ' Reason: ' + esc(o.cancel_reason) : ''}</div>`
        : `<ol class="steps">${steps}</ol>
           ${progress}
           ${deliverySuccess}
           <div class="order-foot"><span id="order-countdown">⏱ ${o.status === 'DELIVERED' ? 'Delivered' : o.eta_minutes != null ? `ETA ~${o.eta_minutes} min` : ''}</span> · Delivering to ${esc(o.delivery_address || state.user?.address || state.user?.city || 'your address')}</div>`
    }
    ${
      active
        ? `<div class="order-actions">
             ${canUpdate ? `<button type="button" class="btn btn-primary btn-sm" id="order-add-cart-btn">Add cart items to order</button>` : ''}
             <button type="button" class="btn btn-ghost btn-sm" id="order-cancel-btn">Cancel order</button>
             <button type="button" class="btn btn-ghost btn-sm" id="order-advance-btn" title="Demo control: ask the simulator to move this order to its next stage now">⏩ Demo: advance</button>
           </div>`
        : ''
    }`;
  startOrderCountdown(o);
  if (pulse) pulseEl($('order-panel'));
}

function startOrderCountdown(order) {
  if (state.orderCountdownTimer) clearInterval(state.orderCountdownTimer);
  state.orderCountdownTimer = null;
  if (!order || TERMINAL_STATUSES.has(order.status) || !order.estimated_delivery_at) return;
  const update = () => {
    const el = $('order-countdown');
    if (!el) return;
    const countdown = formatCountdown(order.estimated_delivery_at);
    el.textContent = countdown ? `⏱ ${countdown}` : `⏱ ETA ~${order.eta_minutes ?? 0} min`;
  };
  update();
  state.orderCountdownTimer = setInterval(update, 1000);
}

/** Handle an authoritative order snapshot coming from chat SSE, order SSE or a REST action. */
function handleOrderEvent(order) {
  if (!order || !order.id) return;
  if (state.order && state.order.id !== order.id) {
    // Chat SSE pushes updates for every order of the user; the panel only tracks the latest known order.
    return;
  }
  const prev = state.order;
  state.order = order;
  renderOrder(true);
  if (prev && prev.status !== order.status) {
    addOrderNotice(order);
    playOrderTone(order.status);
    if (order.status === 'DELIVERED') toast(`🎉 Order ${order.id} delivered. Enjoy!`, 4500);
    else if (order.status === 'CANCELLED') toast(`Order ${order.id} was cancelled.`, 4200);
    else toast(`${STATUS_EMOJI[order.status] || '📦'} ${order.id}: ${order.status_label || STATUS_LABELS[order.status] || order.status}`, 2600);
  }
  if (TERMINAL_STATUSES.has(order.status) && state.orderStreamId === order.id) closeOrderStream();
}

async function onOrderClick(ev) {
  const btn = ev.target.closest('button');
  if (!btn || !state.order) return;
  const id = state.order.id;
  if (!['order-cancel-btn', 'order-advance-btn', 'order-add-cart-btn'].includes(btn.id)) return;
  btn.disabled = true;
  try {
    if (btn.id === 'order-add-cart-btn') {
      const res = await api(`/api/orders/${encodeURIComponent(id)}/add-cart`, { method: 'POST', body: {} });
      if (res.order) handleOrderEvent(res.order);
      if (res.cart) {
        state.cart = res.cart;
        renderCart(true);
      }
      toast('Cart items added to your order.');
    } else if (btn.id === 'order-cancel-btn') {
      const res = await api(`/api/orders/${encodeURIComponent(id)}/cancel`, {
        method: 'POST',
        body: { reason: 'Cancelled from the Genie panel' },
      });
      if (res.order) handleOrderEvent(res.order);
    } else {
      const res = await api(`/api/orders/${encodeURIComponent(id)}/advance`, { method: 'POST', body: {} });
      if (res.order) handleOrderEvent(res.order);
    }

  } catch (err) {
    toast(err.message || 'That action is not available right now.');
    btn.disabled = false;
  }
}

async function openHistory() {
  $('history-modal').classList.remove('hidden');
  $('history-list').classList.remove('hidden');
  $('history-detail').classList.add('hidden');
  $('history-list').innerHTML = '<p class="muted">Loading orders…</p>';
  try {
    const data = await api('/api/orders');
    state.history = data.orders || [];
    renderHistory();
  } catch (err) {
    $('history-list').innerHTML = `<p class="form-error">${esc(err.message || 'Could not load order history.')}</p>`;
  }
}

function closeHistory() {
  $('history-modal').classList.add('hidden');
}

function renderHistory() {
  const list = $('history-list');
  if (!state.history.length) {
    list.innerHTML = '<p class="muted">No previous orders yet.</p>';
    return;
  }
  list.innerHTML = state.history
    .map((o) => {
      const status = o.status_label || STATUS_LABELS[o.status] || o.status;
      const date = fmtWhen(o.placed_at);
      const items = (o.items || []).map((i) => `${i.quantity} × ${esc(i.name)}`).join(', ');
      return `<button type="button" class="history-item" data-order-id="${esc(o.id)}">
        <span class="history-item-top"><strong>${esc(o.restaurant?.name || 'Twiggy order')}</strong><span>${esc(status)}</span></span>
        <span class="history-item-meta">${esc(date)} · ${esc(o.id)} · ₹${fmt(o.total)}</span>
        <span class="history-item-products">${items || 'No item details'}</span>
        <span class="history-track">Track / review →</span>
      </button>`;
    })
    .join('');
}

async function onHistoryClick(ev) {
  const item = ev.target.closest('.history-item');
  if (!item) return;
  const orderId = item.dataset.orderId;
  $('history-list').classList.add('hidden');
  $('history-detail').classList.remove('hidden');
  $('history-detail-body').innerHTML = '<p class="muted">Loading order…</p>';
  let order;
  try {
    const data = await api(`/api/orders/${encodeURIComponent(orderId)}`);
    order = data.order;
  } catch (err) {
    $('history-detail-body').innerHTML = `<p class="form-error">${esc(err.message || 'Could not load this order.')}</p>`;
    return;
  }
  if (!order) return;
  closeOrderStream();
  state.order = order;
  renderOrder(true);
  ensureOrderStream(order);
  renderHistoryDetail(order);
}

function renderHistoryDetail(order) {
  const timeline = order.timeline || [];
  const statusIndex = STATUS_FLOW.indexOf(order.status);
  const steps = STATUS_FLOW.map((status, index) => {
    const event = timeline.find((e) => e.status === status);
    const stateClass = statusIndex < 0 ? 'todo' : index < statusIndex ? 'done' : index === statusIndex ? 'current' : 'todo';
    return `<li class="history-step ${stateClass}">
      <span>${stateClass === 'done' ? '✓' : stateClass === 'current' ? '●' : '○'}</span>
      <div><strong>${esc(STATUS_LABELS[status])}</strong>${event ? `<small>${esc(fmtTime(event.at))}</small>` : ''}</div>
    </li>`;
  }).join('');
  const items = (order.items || [])
    .map((i) => `<div class="history-detail-item"><span>${i.quantity} × ${esc(i.name)}</span><strong>₹${fmt(i.line_total)}</strong></div>`)
    .join('');
  $('history-detail-body').innerHTML = `
    <div class="history-detail-head">
      <div>
        <span class="history-detail-id">${esc(order.id)}</span>
        <h3>${esc(order.restaurant?.name || 'Twiggy order')}</h3>
        <p>${esc(order.restaurant?.cuisine || '')}${order.restaurant?.city ? ` · ${esc(order.restaurant.city)}` : ''}</p>
      </div>
      <span class="history-detail-status">${esc(order.status_label || STATUS_LABELS[order.status] || order.status)}</span>
    </div>
    <div class="history-detail-summary">
      <span>Placed ${esc(fmtWhen(order.placed_at))}</span>
      <span>Estimated delivery ~${order.eta_minutes ?? 0} min</span>
      <span>Deliver to ${esc(order.delivery_address || 'your address')}</span>
    </div>
    <div class="history-detail-items">${items}</div>
    <div class="history-detail-total"><span>Total</span><strong>₹${fmt(order.total)}</strong></div>
    <ol class="history-detail-timeline">${steps}</ol>`;
}

function backToHistory() {
  $('history-detail').classList.add('hidden');
  $('history-list').classList.remove('hidden');
}

function closeOrderStream() {
  if (state.orderAbort) {
    try {
      state.orderAbort.abort();
    } catch {
      /* ignore */
    }
  }
  state.orderAbort = null;
  state.orderStreamId = null;
}

function ensureOrderStream(order) {
  if (!order || !order.id || TERMINAL_STATUSES.has(order.status)) {
    if (state.orderStreamId && (!order || state.orderStreamId === order.id)) closeOrderStream();
    return;
  }
  if (state.orderStreamId === order.id) return;
  closeOrderStream();
  subscribeOrderStream(order.id);
}

/** Standalone live order stream so the timeline keeps moving after a reload or while browsing old chats. */
async function subscribeOrderStream(orderId) {
  const controller = new AbortController();
  state.orderAbort = controller;
  state.orderStreamId = orderId;
  try {
    const res = await fetch(`/api/orders/${encodeURIComponent(orderId)}/stream`, {
      headers: { Authorization: `Bearer ${state.token}`, Accept: 'text/event-stream' },
      signal: controller.signal,
    });
    if (!res.ok || !res.body) {
      if (state.orderStreamId === orderId) {
        state.orderStreamId = null;
        state.orderAbort = null;
      }
      return;
    }
    await readSSE(
      res,
      (event, data) => {
        if (event === 'order' || event === 'order_update') handleOrderEvent(data);
      },
      controller.signal,
    );
  } catch (err) {
    if (err?.name !== 'AbortError') console.warn('order stream:', err.message);
  }
  if (state.orderStreamId === orderId) {
    state.orderStreamId = null;
    state.orderAbort = null;
  }
}

// --------------------------------- Voice ----------------------------------

function setupVoice() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return;
  const btn = $('mic-btn');
  btn.classList.remove('hidden');
  try {
    const rec = new SR();
    rec.lang = 'en-IN';
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    rec.onresult = (e) => {
      const transcript = e.results?.[0]?.[0]?.transcript || '';
      if (transcript.trim()) {
        $('composer-input').value = transcript.trim();
        autoGrow();
        sendMessage(transcript.trim());
      }
    };
    rec.onend = () => {
      state.recognizing = false;
      btn.textContent = '🎤';
    };
    rec.onerror = () => {
      state.recognizing = false;
      btn.textContent = '🎤';
      toast('Voice input is not available right now.');
    };
    state.voiceRec = rec;
    btn.addEventListener('click', () => {
      if (state.streaming) return;
      if (state.recognizing) {
        try {
          rec.stop();
        } catch {
          /* ignore */
        }
        return;
      }
      try {
        state.recognizing = true;
        btn.textContent = '⏹';
        rec.start();
      } catch {
        state.recognizing = false;
        btn.textContent = '🎤';
      }
    });
  } catch {
    /* speech recognition constructor failed — keep the button hidden */
  }
}

// ------------------------------ Drawers -----------------------------------

function closeDrawers() {
  document.body.classList.remove('sidebar-open', 'context-open');
}

// -------------------------------- Events ----------------------------------

function wireEvents() {
  // Auth
  $('tab-login').addEventListener('click', () => setAuthTab('login'));
  $('tab-signup').addEventListener('click', () => setAuthTab('signup'));
  $('login-form').addEventListener('submit', onLoginSubmit);
  $('signup-form').addEventListener('submit', onSignupSubmit);
  $('logout-btn').addEventListener('click', logout);

  // Sidebar / sessions
  $('new-chat-btn').addEventListener('click', newChat);
  $('session-list').addEventListener('click', onSessionListClick);
  $('session-list').addEventListener('keydown', onSessionListKey);

  // Profile
  $('edit-profile-btn').addEventListener('click', openProfileModal);
  $('edit-profile-btn-2').addEventListener('click', openProfileModal);
  $('profile-close-btn').addEventListener('click', closeProfileModal);
  $('profile-cancel-btn').addEventListener('click', closeProfileModal);
  $('profile-form').addEventListener('submit', onProfileSubmit);
  $('profile-modal').addEventListener('click', (ev) => {
    if (ev.target === $('profile-modal')) closeProfileModal();
  });

  // Composer
  $('composer').addEventListener('submit', (ev) => {
    ev.preventDefault();
    sendMessage($('composer-input').value);
  });
  $('composer-input').addEventListener('input', autoGrow);
  $('composer-input').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      if (!state.streaming) sendMessage($('composer-input').value);
    }
  });
  $('stop-btn').addEventListener('click', stopStreaming);
  $('history-btn').addEventListener('click', openHistory);
  $('history-close-btn').addEventListener('click', closeHistory);
  $('history-back-btn').addEventListener('click', backToHistory);
  $('history-modal').addEventListener('click', (ev) => {
    if (ev.target === $('history-modal')) closeHistory();
  });
  $('history-list').addEventListener('click', onHistoryClick);
  $('sound-toggle-btn').addEventListener('click', () => {
    setSoundMuted(!state.soundMuted);
    if (!state.soundMuted) ensureAudioContext();
  });

  // Suggestions
  $('suggestions').addEventListener('click', (ev) => {
    const chip = ev.target.closest('.chip');
    if (chip) sendMessage(chip.dataset.text);
  });

  // Cart & order panels
  $('cart-body').addEventListener('click', onCartClick);
  $('order-body').addEventListener('click', onOrderClick);

  // Drawers (mobile / tablet)
  $('sidebar-toggle-btn').addEventListener('click', () => {
    document.body.classList.toggle('sidebar-open');
    document.body.classList.remove('context-open');
  });
  $('context-toggle-btn').addEventListener('click', () => {
    document.body.classList.toggle('context-open');
    document.body.classList.remove('sidebar-open');
  });
  $('context-close-btn').addEventListener('click', closeDrawers);
  $('drawer-backdrop').addEventListener('click', closeDrawers);

  // Keyboard
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      if (!$('history-modal').classList.contains('hidden')) closeHistory();
      else if (!$('profile-modal').classList.contains('hidden')) closeProfileModal();
      else closeDrawers();
    }
  });
}

// --------------------------------- Init -----------------------------------

function init() {
  buildSelects();
  wireEvents();
  syncSoundToggle();
  setupVoice();
  if (state.token) bootWithToken();
  else showAuth();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();

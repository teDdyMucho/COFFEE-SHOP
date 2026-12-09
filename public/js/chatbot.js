// Brew Assistant chat widget (FR-005).
//
// The widget never produces answers itself. Every message goes to
// POST /api/chat, which forwards it to the n8n workflow; if that fails the
// customer sees the fallback message returned by the backend.

import { api, el, refreshIcons, uuid } from './common.js';

const SESSION_KEY = 'dailybrew.chat.sessionId';
const HISTORY_KEY = 'dailybrew.chat.history';
const MAX_HISTORY = 60;
const WELCOME =
  'Hi! Welcome to The Daily Brew Café. I can help you explore our menu, check opening hours, and make a table reservation. How can I help you today?';
const FALLBACK = 'Our assistant is temporarily unavailable. Please try again or use our reservation form.';

const QUICK_ACTIONS = [
  { label: 'View Menu', message: 'Can you show me the menu?' },
  { label: 'Book a Table', message: 'I would like to book a table.' },
  { label: 'Opening Hours', message: 'What are your opening hours?' },
  { label: 'Bestsellers', message: 'What are your bestsellers?' },
  { label: 'Contact Us', message: 'How can I contact the café?' },
];

function readStorage(key) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null; // storage blocked (private mode etc.) — the chat still works for this page view
  }
}

function writeStorage(key, value) {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
}

function newSessionId() {
  const id = uuid();
  writeStorage(SESSION_KEY, id);
  return id;
}

function loadSessionId() {
  const stored = readStorage(SESSION_KEY);
  return stored && /^[A-Za-z0-9_-]{8,64}$/.test(stored) ? stored : newSessionId();
}

function loadHistory() {
  try {
    const parsed = JSON.parse(readStorage(HISTORY_KEY) || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((m) => m && ['user', 'assistant', 'error'].includes(m.role) && typeof m.text === 'string')
      .slice(-MAX_HISTORY);
  } catch {
    return [];
  }
}

function timeLabel(timestamp) {
  return new Intl.DateTimeFormat('en-PH', { hour: 'numeric', minute: '2-digit' }).format(new Date(timestamp));
}

export function initChatbot() {
  const launcher = document.getElementById('chat-launcher');
  const windowEl = document.getElementById('chat-window');
  if (!launcher || !windowEl) return;

  const messagesEl = document.getElementById('chat-messages');
  const typingEl = document.getElementById('chat-typing');
  const quickEl = document.getElementById('chat-quick');
  const form = document.getElementById('chat-form');
  const input = document.getElementById('chat-input');
  const sendBtn = document.getElementById('chat-send');

  let sessionId = loadSessionId();
  let history = loadHistory();
  let sending = false;
  let requestController = null;

  function scrollToBottom() {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  /** Renders one message. Text is inserted with textContent, so HTML is shown literally. */
  function renderMessage(message) {
    const isUser = message.role === 'user';
    const bubble = el('div', { class: 'chat-bubble' });
    bubble.textContent = message.text;

    const children = [
      el('span', { class: 'visually-hidden', text: isUser ? 'You said: ' : 'Brew Assistant said: ' }),
      bubble,
    ];
    if (message.role === 'error') {
      children.push(
        el('a', { class: 'chat-link', href: '#reservations', text: 'Open the reservation form', onclick: close })
      );
    }
    children.push(el('time', { class: 'chat-time', datetime: new Date(message.at).toISOString(), text: timeLabel(message.at) }));

    messagesEl.append(
      el('div', { class: `chat-message chat-message-${isUser ? 'user' : 'assistant'}${message.role === 'error' ? ' is-error' : ''}` }, children)
    );
    scrollToBottom();
  }

  function addMessage(role, text, { persist = true } = {}) {
    const message = { role, text, at: Date.now() };
    if (persist) {
      history.push(message);
      history = history.slice(-MAX_HISTORY);
      writeStorage(HISTORY_KEY, JSON.stringify(history));
    }
    renderMessage(message);
  }

  function renderConversation() {
    messagesEl.replaceChildren();
    renderMessage({ role: 'assistant', text: WELCOME, at: history.length ? history[0].at : Date.now() });
    history.forEach(renderMessage);
  }

  function setSending(value) {
    sending = value;
    typingEl.hidden = !value;
    sendBtn.disabled = value;
    windowEl.setAttribute('aria-busy', String(value));
    for (const button of quickEl.querySelectorAll('button')) button.disabled = value;
    if (value) scrollToBottom();
  }

  async function send(text) {
    const message = text.trim();
    if (!message || sending) return; // blocks duplicate submissions while a reply is pending
    const sessionAtSend = sessionId;

    addMessage('user', message);
    input.value = '';
    autoGrow();
    setSending(true);
    requestController = new AbortController();

    try {
      const { data } = await api('/api/chat', {
        method: 'POST',
        body: { sessionId: sessionAtSend, message },
        signal: requestController.signal,
      });
      if (sessionAtSend === sessionId) addMessage('assistant', data.output);
    } catch (error) {
      if (error.name === 'AbortError') return; // conversation was cleared
      const rateLimited = error.status === 429 || error.status === 400;
      if (sessionAtSend === sessionId) addMessage('error', rateLimited ? error.message : FALLBACK);
    } finally {
      if (sessionAtSend === sessionId) setSending(false);
      requestController = null;
    }
  }

  function clearConversation() {
    if (requestController) requestController.abort();
    history = [];
    writeStorage(HISTORY_KEY, null);
    sessionId = newSessionId(); // n8n memory is keyed by session, so this starts a fresh conversation
    setSending(false);
    renderConversation();
    input.focus();
  }

  function autoGrow() {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 120)}px`;
  }

  function open() {
    windowEl.hidden = false;
    launcher.setAttribute('aria-expanded', 'true');
    launcher.classList.add('is-open');
    scrollToBottom();
    input.focus();
  }

  function close() {
    windowEl.hidden = true;
    launcher.setAttribute('aria-expanded', 'false');
    launcher.classList.remove('is-open');
  }

  launcher.addEventListener('click', () => (windowEl.hidden ? open() : close()));
  document.getElementById('chat-close').addEventListener('click', () => {
    close();
    launcher.focus();
  });
  document.getElementById('chat-clear').addEventListener('click', clearConversation);
  windowEl.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      close();
      launcher.focus();
    }
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    send(input.value);
  });
  input.addEventListener('keydown', (event) => {
    // Enter sends; Shift+Enter inserts a new line. Ignore Enter while an IME is composing.
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      send(input.value);
    }
  });
  input.addEventListener('input', autoGrow);

  quickEl.replaceChildren(
    ...QUICK_ACTIONS.map((action) =>
      el('button', { type: 'button', class: 'chat-chip', text: action.label, onclick: () => send(action.message) })
    )
  );

  renderConversation();
  refreshIcons();
}

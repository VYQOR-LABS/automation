import { getExecutionDiagnostics } from './execution-diagnostics.js';

type TraceEvent = {
  sequence: number;
  stage: string;
  status: string;
  timestamp: string;
  durationMs?: string | number | null;
  input?: unknown;
  output?: unknown;
  error?: string | null;
  metadata?: unknown;
};

type Execution = {
  id: string;
  flowId: string;
  requestText: string;
  status: string;
  intent?: string | null;
  tools: string[];
  model?: string | null;
  fallbackUsed: boolean;
  finalResponse?: string | null;
  durationMs?: string | null;
  startedAt: string;
  completedAt?: string | null;
  events: TraceEvent[];
};

type DashboardConfig = {
  environment: string;
  app: string;
  provider: string;
  model: string;
  tools: Array<{ name: string; description: string; risk: string }>;
  integrations: Array<{ name: string; configured: boolean; detail: string }>;
};

type HeldCustomerMessage = {
  id: string;
  conversationKey: string;
  customerMessage: string;
  reason: string;
  executionId: string;
  retryCount: number;
};

type BusinessKnowledgeGap = {
  id: string;
  question: string;
  occurrences: number;
  firstSeenAt: string;
  lastSeenAt: string;
};

type CompanyContactRoute = {
  type: 'phone' | 'email' | 'whatsapp' | 'payment';
  label: string;
  value: string;
};

type VerifiedCompanyFacts = {
  companyName: string;
  website: string;
  businessHours: string;
  timeZone: string;
  contactRoutes: CompanyContactRoute[];
};

type UrgentConversation = {
  id: string;
  executionId: string;
  conversationKey: string;
  createdAt: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const byId = <T extends HTMLElement>(id: string) => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing dashboard element: ${id}`);
  return element as T;
};

const workspace = byId<HTMLDivElement>('workspace');
const login = byId<HTMLElement>('login');
const app = byId<HTMLElement>('app');
const requestHistoryItems: Array<{ method: string; endpoint: string; body: string; response: string }> = [];
let token = sessionStorage.getItem('vico-dashboard-token') ?? '';
let currentExecution: Execution | undefined;
let dashboardConfig: DashboardConfig | undefined;
let activeView = 'playground';
let heldMessagePoll: ReturnType<typeof setInterval> | undefined;
let urgentConversationPoll: ReturnType<typeof setInterval> | undefined;

function json(value: unknown) {
  return JSON.stringify(value, null, 2);
}

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
  className?: string,
) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function setStatus(id: string, message: string, error = false) {
  const status = byId<HTMLDivElement>(id);
  status.textContent = message;
  status.classList.toggle('error', error);
}

async function api<T>(url: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  const response = await fetch(url, { ...init, headers });
  const responseText = await response.text();
  let payload: unknown;
  try {
    payload = responseText ? JSON.parse(responseText) as unknown : null;
  } catch {
    payload = responseText;
  }
  if (!response.ok) {
    const message = typeof payload === 'object' && payload !== null && 'error' in payload
      ? String(payload.error)
      : `${response.status} ${response.statusText}`;
    throw new Error(message);
  }
  return payload as T;
}

function showConnected(config: DashboardConfig) {
  dashboardConfig = config;
  login.classList.add('hidden');
  app.classList.remove('hidden');
  byId<HTMLSpanElement>('environment-label').textContent = `Environment ${config.environment}`;
  const providerStatus = byId<HTMLSpanElement>('api-status');
  providerStatus.textContent = `${config.provider} · ${config.model}`;
  providerStatus.title = `Configured AI provider: ${config.provider}; model: ${config.model}`;
  providerStatus.setAttribute('aria-label', providerStatus.title);
  renderView(activeView);
  void refreshKnowledgeWarning();
  void refreshHeldMessages();
  if (heldMessagePoll) clearInterval(heldMessagePoll);
  heldMessagePoll = setInterval(() => void refreshHeldMessages(), 60_000);
  void refreshUrgentConversations();
  if (urgentConversationPoll) clearInterval(urgentConversationPoll);
  urgentConversationPoll = setInterval(() => void refreshUrgentConversations(), 30_000);
}

async function refreshKnowledgeWarning() {
  const warning = document.getElementById('knowledge-warning');
  const message = document.getElementById('knowledge-warning-message');
  if (!warning || !message || !token) return;

  try {
    const status = await api<{ whatWeOfferEmpty: boolean }>('/api/dashboard/knowledge-base');
    warning.classList.toggle('hidden', !status.whatWeOfferEmpty);
    warning.classList.remove('error');
    message.textContent = 'What we offer has no approved service entries.';
  } catch (error) {
    warning.classList.remove('hidden');
    warning.classList.add('error');
    message.textContent = `Could not check What we offer: ${
      error instanceof Error ? error.message : 'Dashboard request failed.'
    }`;
  }
}

async function refreshUrgentConversations() {
  const alert = document.getElementById('urgent-alert');
  const container = document.getElementById('urgent-conversations');
  const count = document.getElementById('urgent-count');
  if (!alert || !container || !count || !token) return;
  try {
    const result = await api<{ conversations: UrgentConversation[] }>(
      '/api/dashboard/urgent-conversations',
    );
    container.replaceChildren();
    count.textContent = `${result.conversations.length} open`;
    alert.classList.toggle('hidden', result.conversations.length === 0);
    result.conversations.forEach((conversation) => {
      const item = element('div', undefined, 'held-message');
      const title = element(
        'strong',
        `URGENT · ${conversation.conversationKey} · ${new Date(conversation.createdAt).toLocaleString()}`,
      );
      const open = element('button', 'Open execution', 'button fixed');
      open.type = 'button';
      open.addEventListener('click', async () => {
        try {
          currentExecution = await api<Execution>(
            `/api/dashboard/executions/${encodeURIComponent(conversation.executionId)}`,
          );
          activeView = 'inspector';
          document.querySelectorAll('nav [data-view]').forEach((entry) => entry.classList.remove('active'));
          document.querySelector('nav [data-view="inspector"]')?.classList.add('active');
          renderInspector(currentExecution);
        } catch (error) {
          title.textContent = error instanceof Error ? error.message : 'Could not load urgent execution.';
        }
      });
      const resolve = element('button', 'Resolve', 'button fixed');
      resolve.type = 'button';
      resolve.addEventListener('click', async () => {
        resolve.disabled = true;
        try {
          await api(
            `/api/dashboard/urgent-conversations/${encodeURIComponent(conversation.id)}/resolve`,
            { method: 'POST' },
          );
          await refreshUrgentConversations();
        } catch (error) {
          title.textContent = error instanceof Error ? error.message : 'Could not resolve urgent flag.';
          resolve.disabled = false;
        }
      });
      item.append(title, open, resolve);
      container.append(item);
    });
  } catch (error) {
    alert.classList.remove('hidden');
    count.textContent = 'Alert unavailable';
    container.replaceChildren(element(
      'p',
      error instanceof Error ? error.message : 'Could not load urgent conversations.',
      'status error',
    ));
  }
}

async function refreshHeldMessages() {
  const alert = document.getElementById('held-alert');
  const container = document.getElementById('held-messages');
  const count = document.getElementById('held-count');
  if (!alert || !container || !count || !token) return;
  try {
    const result = await api<{ heldMessages: HeldCustomerMessage[] }>(
      '/api/dashboard/held-messages',
    );
    container.replaceChildren();
    count.textContent = `${result.heldMessages.length} waiting`;
    alert.classList.toggle('hidden', result.heldMessages.length === 0);
    result.heldMessages.forEach((held) => {
      const item = element('div', undefined, 'held-message');
      const title = element('strong', `Held · ${held.conversationKey}`);
      const message = element('pre', held.customerMessage);
      const reason = element('p', held.reason);
      const retry = element('button', 'Retry with AI', 'button primary fixed');
      retry.type = 'button';
      retry.addEventListener('click', async () => {
        retry.disabled = true;
        try {
          const run = await api<{ executionId: string }>(
            `/api/dashboard/held-messages/${encodeURIComponent(held.id)}/retry`,
            { method: 'POST' },
          );
          await followExecution(run.executionId);
          await refreshHeldMessages();
        } catch (error) {
          reason.textContent = error instanceof Error ? error.message : 'Retry failed.';
          retry.disabled = false;
        }
      });
      item.append(title, message, reason, retry);
      container.append(item);
    });
  } catch (error) {
    alert.classList.remove('hidden');
    count.textContent = 'Alert unavailable';
    container.replaceChildren(element(
      'p',
      error instanceof Error ? error.message : 'Could not load held messages.',
      'status error',
    ));
  }
}

async function connect(value: string) {
  token = value.trim();
  dashboardConfig = await api<DashboardConfig>('/api/dashboard/config');
  sessionStorage.setItem('vico-dashboard-token', token);
  showConnected(dashboardConfig);
}

byId<HTMLFormElement>('login-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const input = byId<HTMLInputElement>('token');
  void connect(input.value).catch((error: unknown) => {
    setStatus('login-status', error instanceof Error ? error.message : 'Connection failed.', true);
  });
});

if (token) {
  void connect(token).catch(() => {
    sessionStorage.removeItem('vico-dashboard-token');
    token = '';
  });
}

document.querySelectorAll<HTMLButtonElement>('nav [data-view]').forEach((button) => {
  button.addEventListener('click', () => {
    activeView = button.dataset.view ?? 'playground';
    document.querySelectorAll('nav [data-view]').forEach((entry) => entry.classList.remove('active'));
    button.classList.add('active');
    renderView(activeView);
  });
});

byId<HTMLButtonElement>('knowledge-warning-action').addEventListener('click', () => {
  document.querySelector<HTMLButtonElement>('nav [data-view="knowledge"]')?.click();
});

async function renderView(view: string) {
  workspace.replaceChildren();
  byId<HTMLHeadingElement>('page-title').textContent = view === 'inspector'
    ? 'AI Inspector'
    : view.charAt(0).toUpperCase() + view.slice(1);
  if (view === 'playground') renderPlayground();
  if (view === 'executions') await renderExecutions();
  if (view === 'inspector') renderInspector(currentExecution);
  if (view === 'integrations') renderIntegrations();
  if (view === 'knowledge') await renderKnowledge();
  if (view === 'logs') await renderLogs();
}

async function renderKnowledge() {
  const companyPanel = element('section', undefined, 'panel stack');
  companyPanel.append(element('h2', 'Verified company facts'));
  companyPanel.append(element(
    'p',
    'These are the only approved company identity and contact details that may appear in customer replies. Leave unknown hours and contact routes blank.',
  ));
  const factsFields = new Map<string, HTMLInputElement | HTMLTextAreaElement>();
  const addFactField = (
    labelText: string,
    key: keyof Omit<VerifiedCompanyFacts, 'contactRoutes'>,
    multiline = false,
  ) => {
    const label = element('label', labelText);
    const field = multiline ? element('textarea') : element('input');
    field.setAttribute('aria-label', labelText);
    factsFields.set(key, field);
    label.append(field);
    companyPanel.append(label);
  };
  addFactField('Customer-facing company name', 'companyName');
  addFactField('Website', 'website');
  addFactField('Business hours', 'businessHours');
  addFactField('Timezone', 'timeZone');
  const routesLabel = element('label', 'Approved contact routes (one per line: type | label | value)');
  const routesEditor = element('textarea');
  routesEditor.setAttribute('aria-label', 'Approved contact routes');
  routesLabel.append(routesEditor);
  companyPanel.append(routesLabel);
  const factsSaveRow = element('div', undefined, 'row');
  const factsSave = element('button', 'Save company facts', 'button primary fixed');
  factsSave.type = 'button';
  const factsStatus = element('div', 'Loading verified company facts…', 'status');
  factsSaveRow.append(factsSave, factsStatus);
  companyPanel.append(factsSaveRow);
  workspace.append(companyPanel);

  try {
    const { facts } = await api<{ facts: VerifiedCompanyFacts }>('/api/dashboard/company-facts');
    for (const key of ['companyName', 'website', 'businessHours', 'timeZone'] as const) {
      factsFields.get(key)!.value = facts[key];
    }
    routesEditor.value = facts.contactRoutes
      .map(({ type, label, value }) => `${type} | ${label} | ${value}`)
      .join('\n');
    factsStatus.textContent = 'Verified company facts loaded.';
  } catch (error) {
    factsStatus.textContent = error instanceof Error ? error.message : 'Could not load company facts.';
    factsStatus.classList.add('error');
  }

  factsSave.addEventListener('click', async () => {
    factsSave.disabled = true;
    factsStatus.classList.remove('error');
    factsStatus.textContent = 'Saving…';
    try {
      const contactRoutes = routesEditor.value.split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [type, label, ...valueParts] = line.split('|').map((part) => part.trim());
          if (!type || !label || valueParts.length === 0) {
            throw new Error('Each contact route must use: type | label | value.');
          }
          return { type, label, value: valueParts.join('|').trim() };
        });
      const facts = {
        companyName: factsFields.get('companyName')!.value,
        website: factsFields.get('website')!.value,
        businessHours: factsFields.get('businessHours')!.value,
        timeZone: factsFields.get('timeZone')!.value,
        contactRoutes,
      };
      await api('/api/dashboard/company-facts', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(facts),
      });
      factsStatus.textContent = 'Verified company facts saved.';
    } catch (error) {
      factsStatus.textContent = error instanceof Error ? error.message : 'Could not save company facts.';
      factsStatus.classList.add('error');
    } finally {
      factsSave.disabled = false;
    }
  });

  const columns = element('div', undefined, 'grid');
  const knowledgePanel = element('section', undefined, 'panel stack');
  const gapsPanel = element('section', undefined, 'panel stack');
  knowledgePanel.append(element('h2', 'Verified business knowledge'));
  knowledgePanel.append(element(
    'p',
    'The mandatory What we offer section starts with a one-line business summary and services overview. Each product or service needs a two- or three-sentence description, who it is for, what it helps with, and how to get started. Entries default to INTERNAL; change to SHAREABLE only when approved. INTERNAL facts never appear in replies.',
  ));
  knowledgePanel.append(element('pre', [
    '## What we offer',
    '[INTERNAL] Business summary: One short sentence about the business.',
    '[INTERNAL] Services overview: A concise overview of the main offerings.',
    '',
    '[INTERNAL] Product or service: Name',
    'Description: Two or three plain-language sentences.',
    'For: Who this is for.',
    'Helps with: The main needs it addresses.',
    'Getting started: The first step, such as arranging a demo.',
  ].join('\n')));
  const editorLabel = element('label', 'Knowledge base (plain text)');
  const editor = element('textarea');
  editor.className = 'knowledge-editor';
  editor.setAttribute('aria-label', 'Verified business knowledge base');
  let lastSavedContent = '';
  editor.placeholder = [
    '## What we offer',
    '[INTERNAL] Business summary: One short sentence about the business.',
    '[INTERNAL] Services overview: A concise, natural-language overview of the main offerings.',
    '',
    '[INTERNAL] Product or service: Name',
    'Description: Two or three plain-language sentences.',
    'For: Who this is for.',
    'Helps with: The main needs it addresses.',
    'Getting started: The first step, such as arranging a demo.',
    '',
    'Change INTERNAL to SHAREABLE only after approving the complete entry.',
    'Add further business facts under other ## headings using explicit status markers.',
  ].join('\n');
  editorLabel.append(editor);
  const saveRow = element('div', undefined, 'row');
  const save = element('button', 'Save knowledge base', 'button primary fixed');
  save.type = 'button';
  const saveStatus = element('div', 'Loading knowledge base…', 'status');
  saveRow.append(save, saveStatus);
  knowledgePanel.append(editorLabel, saveRow);
  gapsPanel.append(element('h2', 'Knowledge gaps'));
  gapsPanel.append(element(
    'p',
    'Questions without an approved answer appear here, most frequent first. Add an approved fact to resolve a gap.',
  ));
  const gapsStatus = element('div', 'Loading knowledge gaps…', 'status');
  const gapsList = element('div', undefined, 'integration-list');
  gapsPanel.append(gapsStatus, gapsList);
  columns.append(knowledgePanel, gapsPanel);
  workspace.append(columns);

  let openGaps: BusinessKnowledgeGap[] = [];
  try {
    const [knowledge, gaps] = await Promise.all([
      api<{ content: string; whatWeOfferEmpty: boolean }>('/api/dashboard/knowledge-base'),
      api<{ gaps: BusinessKnowledgeGap[] }>('/api/dashboard/knowledge-gaps'),
    ]);
    editor.value = knowledge.content
      ? /^##\s+What we offer\s*$/im.test(knowledge.content)
        ? knowledge.content
        : `## What we offer\n\n${knowledge.content}`
      : '## What we offer\n';
    lastSavedContent = knowledge.content;
    openGaps = gaps.gaps;
    saveStatus.textContent = knowledge.whatWeOfferEmpty
      ? 'No approved product or service entries yet.'
      : `${knowledge.content.length} characters loaded`;
    gapsStatus.textContent = openGaps.length
      ? `${openGaps.length} unanswered question${openGaps.length === 1 ? '' : 's'}`
      : 'No open knowledge gaps.';
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not load business knowledge.';
    saveStatus.textContent = message;
    saveStatus.classList.add('error');
    gapsStatus.textContent = message;
    gapsStatus.classList.add('error');
  }

  save.addEventListener('click', async () => {
    save.disabled = true;
    saveStatus.classList.remove('error');
    saveStatus.textContent = 'Saving…';
    try {
      await api('/api/dashboard/knowledge-base', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: editor.value }),
      });
      lastSavedContent = editor.value;
      saveStatus.textContent = 'Knowledge base saved.';
      await refreshKnowledgeWarning();
    } catch (error) {
      saveStatus.textContent = error instanceof Error ? error.message : 'Could not save knowledge base.';
      saveStatus.classList.add('error');
    } finally {
      save.disabled = false;
    }
  });

  for (const gap of openGaps) {
    const details = element('details', undefined, 'integration');
    details.style.display = 'block';
    const summary = element(
      'summary',
      `${gap.question} · ${gap.occurrences} occurrence${gap.occurrences === 1 ? '' : 's'}`,
    );
    const form = element('div', undefined, 'stack');
    form.style.marginTop = '12px';
    const sectionLabel = element('label', 'Section');
    const section = element('input');
    section.value = 'Frequently asked questions';
    sectionLabel.append(section);
    const statusLabel = element('label', 'Fact status');
    const status = element('select');
    for (const [value, label] of [
      ['shareable', 'Shareable'],
      ['internal', 'Internal'],
      ['needs_team', 'Needs team'],
    ]) {
      const option = element('option', label);
      option.value = value;
      status.append(option);
    }
    status.value = 'shareable';
    statusLabel.append(status);
    const answerLabel = element('label', 'Approved answer / fact');
    const answer = element('textarea');
    answer.className = 'message-editor';
    answerLabel.append(answer);
    const controls = element('div', undefined, 'row');
    const add = element('button', 'Save fact and resolve', 'button primary fixed');
    add.type = 'button';
    const result = element('div', '', 'status');
    controls.append(add, result);
    form.append(sectionLabel, statusLabel, answerLabel, controls);
    add.addEventListener('click', async () => {
      add.disabled = true;
      result.classList.remove('error');
      result.textContent = 'Saving…';
      try {
        const editorTextAtSubmit = editor.value;
        const addedFact = {
          section: section.value,
          status: status.value,
          content: answer.value,
        };
        const saved = await api<{ content: string }>(
          `/api/dashboard/knowledge-gaps/${encodeURIComponent(gap.id)}/fact`,
          {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
            body: JSON.stringify(addedFact),
          },
        );
        if (editor.value === editorTextAtSubmit && editorTextAtSubmit === lastSavedContent) {
          editor.value = saved.content;
        } else {
          const factLine = `## ${addedFact.section}\n[${addedFact.status.replace('_', ' ').toUpperCase()}] ${addedFact.content}`;
          editor.value = `${editor.value.trimEnd()}${editor.value.trim() ? '\n\n' : ''}${factLine}`;
        }
        lastSavedContent = saved.content;
        saveStatus.textContent = editor.value === saved.content
          ? 'Knowledge base updated with the new fact.'
          : 'Fact saved; your unsaved edits were preserved. Review and save the editor to apply them.';
        result.textContent = 'Fact saved; gap resolved.';
        details.remove();
      } catch (error) {
        result.textContent = error instanceof Error ? error.message : 'Could not save fact.';
        result.classList.add('error');
        add.disabled = false;
      }
    });
    details.append(summary, form);
    gapsList.append(details);
  }
}

function renderPlayground() {
  const columns = element('div', undefined, 'grid');
  const requestPanel = element('section', undefined, 'panel stack');
  const responsePanel = element('section', undefined, 'panel stack');
  const title = element('div', undefined, 'title-row');
  title.append(element('h2', 'API Playground'));
  title.append(element('span', 'Traced automation run', 'badge'));
  requestPanel.append(title);
  const methodRow = element('div', undefined, 'row');
  const methodLabel = element('label', 'Method');
  const method = element('select');
  for (const option of ['POST', 'GET', 'PUT', 'PATCH', 'DELETE']) {
    const entry = element('option', option);
    entry.value = option;
    method.append(entry);
  }
  method.value = 'POST';
  methodLabel.append(method);
  const endpointLabel = element('label', 'Endpoint');
  const endpoint = element('input');
  endpoint.value = '/api/dashboard/run';
  endpointLabel.append(endpoint);
  methodRow.append(methodLabel, endpointLabel);
  requestPanel.append(methodRow);

  const conversationRow = element('div', undefined, 'row');
  const conversationKeyLabel = element('label', 'Conversation key');
  const conversationKey = element('input');
  conversationKey.value = localStorage.getItem('vico-dashboard-conversation-key') ?? 'test-001';
  conversationKey.setAttribute('aria-label', 'Conversation key');
  conversationKeyLabel.append(conversationKey);
  const clearConversation = element('button', 'Clear conversation', 'button fixed');
  clearConversation.type = 'button';
  conversationRow.append(conversationKeyLabel, clearConversation);
  requestPanel.append(conversationRow);
  conversationKey.addEventListener('input', () => {
    localStorage.setItem('vico-dashboard-conversation-key', conversationKey.value);
  });

  const headersLabel = element('label', 'Request headers (JSON)');
  const headersEditor = element('textarea');
  headersEditor.value = '{\n  "content-type": "application/json"\n}';
  headersEditor.setAttribute('aria-label', 'Request headers');
  headersLabel.append(headersEditor);
  requestPanel.append(headersLabel);

  const bodyLabel = element('label', 'JSON request body');
  const bodyEditor = element('textarea');
  bodyEditor.value = '{\n  "message": "Is Wilfred free tomorrow at noon?"\n}';
  bodyEditor.className = 'message-editor';
  bodyLabel.append(bodyEditor);
  requestPanel.append(bodyLabel);

  const controls = element('div', undefined, 'row');
  const send = element('button', 'Send request', 'button primary fixed');
  send.type = 'button';
  const status = element('div', 'Ready', 'status');
  status.id = 'playground-status';
  controls.append(send, status);
  requestPanel.append(controls);
  const requestPreview = element('pre', '');
  requestPreview.id = 'request-preview';
  requestPanel.append(element('h3', 'Request sent'), requestPreview);

  responsePanel.append(element('h2', 'Response'));
  const responseMeta = element('div', 'No request sent yet', 'status');
  responseMeta.id = 'response-meta';
  const responseViewer = element('pre', 'The response body will appear here.');
  responseViewer.id = 'response-viewer';
  responsePanel.append(responseMeta, responseViewer, element('h3', 'Recent requests'));
  const requestHistory = element('div', undefined, 'history');
  requestHistory.id = 'request-history';
  const liveTimeline = element('div', undefined, 'event-list');
  liveTimeline.id = 'live-timeline';
  responsePanel.append(requestHistory, element('h3', 'Live execution timeline'), liveTimeline);
  columns.append(requestPanel, responsePanel);
  workspace.append(columns);

  const renderHistory = () => {
    requestHistory.replaceChildren();
    requestHistoryItems.slice(-8).reverse().forEach((entry) => {
      const item = element('button', `${entry.method} ${entry.endpoint}`, 'history-item');
      item.type = 'button';
      item.title = 'Repeat this request';
      item.addEventListener('click', () => {
        method.value = entry.method;
        endpoint.value = entry.endpoint;
        bodyEditor.value = entry.body;
        bodyEditor.dispatchEvent(new Event('input'));
      });
      requestHistory.append(item);
    });
  };
  renderHistory();

  clearConversation.addEventListener('click', async () => {
    const key = conversationKey.value.trim();
    if (!key) {
      setStatus('playground-status', 'Enter a conversation key first.', true);
      return;
    }
    clearConversation.disabled = true;
    try {
      const cleared = await api<{ cleared: boolean }>(
        `/api/dashboard/conversations/${encodeURIComponent(key)}`,
        { method: 'DELETE' },
      );
      setStatus('playground-status', cleared.cleared
        ? `Conversation "${key}" cleared.`
        : 'Conversation could not be cleared.');
    } catch (error) {
      setStatus(
        'playground-status',
        error instanceof Error ? error.message : 'Could not clear the conversation.',
        true,
      );
    } finally {
      clearConversation.disabled = false;
    }
  });

  send.addEventListener('click', async () => {
    send.disabled = true;
    setStatus('playground-status', 'Sending request…');
    const started = performance.now();
    let response: Response | undefined;
    try {
      const parsedHeaders = JSON.parse(headersEditor.value) as unknown;
      if (typeof parsedHeaders !== 'object' || parsedHeaders === null || Array.isArray(parsedHeaders)) {
        throw new Error('Headers must be a JSON object.');
      }
      const target = new URL(endpoint.value, window.location.origin);
      if (target.origin !== window.location.origin || !target.pathname.startsWith('/api/')) {
        throw new Error('Only same-origin /api/ endpoints can be called from this playground.');
      }
      const headers = new Headers(parsedHeaders as Record<string, string>);
      if (target.pathname.startsWith('/api/dashboard/')) headers.set('Authorization', `Bearer ${token}`);
      let body = bodyEditor.value.trim();
      if (target.pathname === '/api/dashboard/run') {
        const key = conversationKey.value.trim();
        if (!key) throw new Error('Enter a conversation key.');
        const payload = JSON.parse(body) as unknown;
        if (!isRecord(payload)) throw new Error('The run request body must be a JSON object.');
        body = JSON.stringify({ ...payload, conversationKey: key });
      }
      const init: RequestInit = {
        method: method.value,
        headers,
        ...(method.value === 'GET' || method.value === 'HEAD' || !body ? {} : { body }),
      };
      const safeHeaders = Object.fromEntries([...headers.entries()].map(([key, value]) => [
        key,
        /authorization|token|secret|password|api[-_]?key/i.test(key) ? '[REDACTED]' : value,
      ]));
      requestPreview.textContent = `${method.value} ${target.pathname}${target.search}\n\n${json(safeHeaders)}\n\n${body || '(no body)'}`;
      response = await fetch(`${target.pathname}${target.search}`, init);
      const responseBody = await response.text();
      let formatted = responseBody;
      try {
        formatted = json(JSON.parse(responseBody) as unknown);
      } catch {
        // Keep plain-text API responses readable.
      }
      responseViewer.textContent = formatted;
      responseMeta.textContent = `${response.status} ${response.statusText} · ${Math.round(performance.now() - started)} ms`;
      setStatus('playground-status', response.ok ? 'Request completed.' : 'Request returned an error.', !response.ok);
      requestHistoryItems.push({
        method: method.value,
        endpoint: endpoint.value,
        body: bodyEditor.value,
        response: responseBody,
      });
      renderHistory();
      if (response.ok && target.pathname === '/api/dashboard/run') {
        const run = JSON.parse(responseBody) as { executionId?: string };
        if (run.executionId) await followExecution(run.executionId);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Request failed.';
      responseMeta.textContent = response ? `${response.status} ${response.statusText}` : 'Request failed';
      responseViewer.textContent = message;
      setStatus('playground-status', message, true);
    } finally {
      send.disabled = false;
    }
  });
}

async function followExecution(executionId: string) {
  const status = document.getElementById('playground-status');
  document.getElementById('live-timeline')?.replaceChildren();
  if (status) status.textContent = `Execution ${executionId} is running…`;
  try {
    const response = await fetch(`/api/dashboard/executions/${executionId}/events`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok || !response.body) throw new Error(`Execution stream failed (${response.status}).`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    while (true) {
      const { value, done } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      const records = pending.split('\n\n');
      pending = records.pop() ?? '';
      for (const record of records) {
        const data = record.split('\n').find((line) => line.startsWith('data: '))?.slice(6);
        if (data) {
          const event = JSON.parse(data) as TraceEvent;
          if (status) status.textContent = `${event.stage}: ${event.status}`;
          const liveTimeline = document.getElementById('live-timeline');
          if (event.stage === 'final_response' || (event.stage === 'request' && event.status === 'failed')) {
            if (liveTimeline) liveTimeline.replaceChildren();
            if (status) status.textContent = event.status === 'failed'
              ? 'Execution failed. Live logs discarded.'
              : 'Execution complete. Live logs discarded.';
          } else if (liveTimeline) {
            const item = element('div', undefined, 'event-item');
            const timestamp = typeof event.timestamp === 'string'
              ? new Date(event.timestamp).toLocaleTimeString()
              : '';
            const details = element('details', undefined, 'live-event-details') as HTMLDetailsElement;
            if (
              event.stage === 'model_input' ||
              event.stage === 'model_output' ||
              event.stage.startsWith('tool_feedback') ||
              event.stage.startsWith('tool:') ||
              event.stage.startsWith('tool_validation:') ||
              event.stage.startsWith('tool_execution:') ||
              event.stage === 'tool_plan_validation' ||
              event.stage === 'calendar_timezone_resolution' ||
              event.stage === 'calendar_availability_analysis' ||
              event.stage === 'context_construction' ||
              event.stage === 'business_claim_grounding'
            ) {
              details.open = true;
            }
            const summary = element('summary', `${timestamp}${event.durationMs === undefined || event.durationMs === null ? '' : ` · ${event.durationMs} ms`} · exact payload`);
            const payload = element('pre', json({
              timestamp: event.timestamp,
              durationMs: event.durationMs ?? null,
              input: event.input ?? null,
              output: event.output ?? null,
              error: event.error ?? null,
              metadata: event.metadata ?? null,
            }));
            details.append(summary, payload);
            item.append(
              element('span', event.stage, 'event-stage'),
              element('span', event.status, `badge ${event.status}`),
              details,
            );
            liveTimeline.append(item);
          }
        }
      }
      if (done) break;
    }
    document.getElementById('live-timeline')?.replaceChildren();
    currentExecution = await api<Execution>(`/api/dashboard/executions/${executionId}`);
    const diagnostics = getExecutionDiagnostics(currentExecution);
    if (diagnostics.configuredProvider || diagnostics.configuredModel) {
      const provider = diagnostics.configuredProvider ?? dashboardConfig?.provider ?? 'AI provider';
      const model = diagnostics.configuredModel ?? dashboardConfig?.model ?? 'model unavailable';
      const providerStatus = byId<HTMLSpanElement>('api-status');
      providerStatus.textContent = `${provider} · ${model}`;
      providerStatus.title = `Configured AI provider: ${provider}; model: ${model}`;
      providerStatus.setAttribute('aria-label', providerStatus.title);
    }
    const result = currentExecution.finalResponse ??
      (diagnostics.errorMessage
        ? `Execution failed${diagnostics.failureStage ? ` during ${diagnostics.failureStage}` : ''}${diagnostics.errorCode ? ` (${diagnostics.errorCode})` : ''}: ${diagnostics.errorMessage}`
        : 'Execution finished without a final response.');
    byId<HTMLPreElement>('response-viewer').textContent = result;
    const responseMeta = byId<HTMLDivElement>('response-meta');
    responseMeta.replaceChildren();
    responseMeta.classList.add('diagnostic-meta');
    const finalResponseEvent = currentExecution.events.find((event) =>
      event.stage === 'final_response' && isRecord(event.output));
    if (
      finalResponseEvent &&
      isRecord(finalResponseEvent.output) &&
      finalResponseEvent.output.sentByAi === true
    ) {
      responseMeta.append(element('span', 'AI replied', 'badge completed'));
    }
    const diagnosticValues = [
      ['Status', currentExecution.status],
      ['Provider', diagnostics.configuredProvider ?? 'Not recorded'],
      ['Configured model', diagnostics.configuredModel ?? 'Not recorded'],
      ['Selected model', diagnostics.selectedModel ?? 'No successful plan'],
      ['Invoked model', diagnostics.invokedModel ?? 'No model input recorded'],
      ['Duration', currentExecution.durationMs !== null && currentExecution.durationMs !== undefined
        ? `${currentExecution.durationMs} ms`
        : 'Unavailable'],
      ['Execution ID', executionId],
    ];
    for (const [label, value] of diagnosticValues) {
      const item = element('div', undefined, 'diagnostic-item');
      item.append(element('span', label), element('strong', value));
      responseMeta.append(item);
    }
    if (status) status.textContent = currentExecution.status === 'failed'
      ? 'Execution failed. See the response and execution diagnostics.'
      : 'Execution complete.';
  } catch (error) {
    if (status) {
      status.textContent = error instanceof Error ? error.message : 'Live updates failed.';
      status.classList.add('error');
    }
  }
}

async function renderExecutions() {
  const panel = element('section', undefined, 'panel stack');
  const title = element('div', undefined, 'title-row');
  title.append(element('h2', 'Execution history'));
  const filter = element('input');
  filter.placeholder = 'Search request, intent, model…';
  filter.setAttribute('aria-label', filter.placeholder);
  title.append(filter);
  panel.append(title);
  const filters = element('div', undefined, 'row');
  const statusFilter = element('select');
  const toolFilter = element('select');
  const intentFilter = element('select');
  const modelFilter = element('select');
  const fallbackFilter = element('select');
  const sinceFilter = element('input');
  const untilFilter = element('input');
  const addOptions = (select: HTMLSelectElement, values: Array<[string, string]>) => {
    values.forEach(([value, label]) => {
      const option = element('option', label);
      option.value = value;
      select.append(option);
    });
  };
  addOptions(statusFilter, [['', 'Any status'], ['running', 'Running'], ['completed', 'Completed'], ['failed', 'Failed']]);
  addOptions(toolFilter, [['', 'Any tool'], ...(dashboardConfig?.tools.map(({ name }) => [name, name] as [string, string]) ?? [])]);
  addOptions(intentFilter, [['', 'Any intent'], ['gmail_search', 'Gmail'], ['calendar_lookup', 'Calendar'], ['memory_search', 'Memory'], ['general-response', 'General response']]);
  addOptions(modelFilter, [['', 'Any model'], [dashboardConfig?.model ?? '', dashboardConfig?.model ?? 'Current model']]);
  addOptions(fallbackFilter, [['', 'Fallback: any'], ['true', 'Fallback used'], ['false', 'No fallback']]);
  sinceFilter.type = 'date';
  untilFilter.type = 'date';
  for (const [label, control] of [
    ['Status', statusFilter],
    ['Tool', toolFilter],
    ['Intent', intentFilter],
    ['Model', modelFilter],
    ['Fallback', fallbackFilter],
    ['From date', sinceFilter],
    ['To date', untilFilter],
  ] as Array<[string, HTMLElement]>) {
    const field = element('label', label);
    field.append(control);
    filters.append(field);
  }
  panel.append(filters);
  const status = element('div', 'Loading executions…', 'status');
  panel.append(status);
  const list = element('div', '','history');
  panel.append(list);
  const pagination = element('div', undefined, 'row');
  const previous = element('button', 'Previous page', 'button fixed');
  const next = element('button', 'Next page', 'button fixed');
  previous.type = 'button';
  next.type = 'button';
  pagination.append(previous, next);
  panel.append(pagination);
  workspace.append(panel);
  let page = 1;
  const load = async () => {
    list.replaceChildren();
    try {
      const params = new URLSearchParams({ page: String(page), pageSize: '25' });
      if (filter.value) params.set('q', filter.value);
      if (statusFilter.value) params.set('status', statusFilter.value);
      if (toolFilter.value) params.set('tool', toolFilter.value);
      if (intentFilter.value) params.set('intent', intentFilter.value);
      if (modelFilter.value) params.set('model', modelFilter.value);
      if (fallbackFilter.value) params.set('fallbackUsed', fallbackFilter.value);
      if (sinceFilter.value) params.set('since', `${sinceFilter.value}T00:00:00.000Z`);
      if (untilFilter.value) params.set('until', `${untilFilter.value}T23:59:59.999Z`);
      const result = await api<{ executions: Execution[] }>(`/api/dashboard/executions?${params}`);
      status.textContent = `${result.executions.length} execution${result.executions.length === 1 ? '' : 's'} on this page`;
      previous.disabled = page <= 1;
      next.disabled = result.executions.length < 25;
      result.executions.forEach((execution) => {
        const row = element('button', undefined, 'execution-row');
        row.append(
          element('span', execution.requestText),
          element('span', execution.status, `badge ${execution.status}`),
          element('span', execution.tools.join(', ') || execution.intent || '—'),
          element('span', new Date(execution.startedAt).toLocaleString()),
        );
        row.type = 'button';
        row.addEventListener('click', () => {
          void api<Execution>(`/api/dashboard/executions/${execution.id}`).then((detail) => {
            currentExecution = detail;
            activeView = 'inspector';
            document.querySelectorAll('nav [data-view]').forEach((entry) => entry.classList.remove('active'));
            document.querySelector('nav [data-view="inspector"]')?.classList.add('active');
            renderInspector(detail);
          }).catch((error: unknown) => {
            status.textContent = error instanceof Error ? error.message : 'Could not load execution.';
            status.classList.add('error');
          });
        });
        list.append(row);
      });
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : 'Could not load executions.';
      status.classList.add('error');
    }
  };
  let debounce: number | undefined;
  filter.addEventListener('input', () => {
    window.clearTimeout(debounce);
    debounce = window.setTimeout(() => void load(), 250);
  });
  [statusFilter, toolFilter, intentFilter, modelFilter, fallbackFilter, sinceFilter, untilFilter].forEach((control) => {
    control.addEventListener('change', () => {
      page = 1;
      void load();
    });
  });
  previous.addEventListener('click', () => {
    if (page > 1) {
      page -= 1;
      void load();
    }
  });
  next.addEventListener('click', () => {
    page += 1;
    void load();
  });
  await load();
}

function traceEvents(execution?: Execution) {
  return execution?.events ?? [];
}

function renderInspector(execution?: Execution) {
  workspace.replaceChildren();
  byId<HTMLHeadingElement>('page-title').textContent = 'AI Inspector';
  const panel = element('section', undefined, 'panel');
  const title = element('div', undefined, 'title-row');
  title.append(element('h2', execution?.requestText ?? 'Select an execution'));
  if (execution) title.append(element('span', execution.status, `badge ${execution.status}`));
  panel.append(title);
  if (!execution) {
    panel.append(element('p', 'Choose an execution from history, or run a request in Playground.'));
    workspace.append(panel);
    return;
  }
  const tabs = [
    'Original request',
    'System instructions',
    'Context',
    'Tool outcomes',
    'Model input',
    'Model output',
    'Execution diagnostics',
    'Final response',
    'Fallback information',
    'Timeline',
  ];
  const tabRow = element('div', undefined, 'tab-row');
  const content = element('pre');
  const details = execution.events ?? [];
  const diagnostics = getExecutionDiagnostics(execution);
  const modelInputs = details.filter((event) => event.stage === 'model_input');
  const modelOutputs = details.filter((event) => event.stage === 'model_output');
  const systemMessages = modelInputs.flatMap((event) => {
    const input = event.input as { messages?: Array<{ role?: string; content?: string }>; input?: Array<{ role?: string; content?: string }> } | undefined;
    const messages = input?.messages ?? input?.input ?? [];
    return messages.filter((message) => message.role === 'system').map((message) => message.content ?? '');
  });
  const values = new Map<string, unknown>([
    ['Original request', { request: execution.requestText, startedAt: execution.startedAt, flowId: execution.flowId }],
    ['System instructions', systemMessages],
    ['Context', details.filter((event) => ['memory_search', 'context_construction', 'retrieval_result_analysis', 'intent_entity_extraction'].includes(event.stage))],
    ['Tool outcomes', details.filter((event) =>
      event.stage === 'tool_plan_validation' ||
      event.stage === 'calendar_timezone_resolution' ||
      event.stage === 'calendar_availability_analysis' ||
      event.stage.startsWith('tool_validation:') ||
      event.stage.startsWith('tool_execution:') ||
      event.stage.startsWith('tool:'))],
    ['Model input', modelInputs],
    ['Model output', modelOutputs],
    ['Final response', { response: execution.finalResponse, status: execution.status, providerModel: execution.model }],
    ['Fallback information', {
      used: execution.fallbackUsed,
      selectedModelOrFallback: execution.model,
      relatedEvents: details.filter((event) => event.stage === 'model_execution'),
    }],
    ['Execution diagnostics', {
      configuredProvider: diagnostics.configuredProvider ?? 'Not recorded in this trace',
      configuredModel: diagnostics.configuredModel ?? 'Not recorded in this trace',
      selectedModel: diagnostics.selectedModel ?? 'No successful planning decision recorded',
      invokedModel: diagnostics.invokedModel ?? 'No model input recorded',
      lastSuccessfulStage: diagnostics.lastSuccessfulStage ?? 'None recorded',
      failureStage: diagnostics.failureStage ?? 'Not recorded',
      errorCode: diagnostics.errorCode ?? 'Not recorded',
      errorMessage: diagnostics.errorMessage ?? 'No failure message recorded',
      executionDurationMs: execution.durationMs ?? null,
      status: execution.status,
    }],
    ['Timeline', details],
  ]);
  const showTab = (name: string) => {
    tabRow.querySelectorAll('button').forEach((button) => button.classList.toggle('active', button.textContent === name));
    content.textContent = json(values.get(name));
  };
  tabs.forEach((name, index) => {
    const button = element('button', name, `tab${index === 0 ? ' active' : ''}`);
    button.type = 'button';
    button.addEventListener('click', () => showTab(name));
    tabRow.append(button);
  });
  panel.append(tabRow, content);
  workspace.append(panel);
  showTab(tabs[0]!);
}

function renderIntegrations() {
  const panel = element('section', undefined, 'panel stack');
  panel.append(element('h2', 'Integrations'));
  panel.append(element('p', 'Connection indicators show safe configuration presence only; the dashboard does not probe Gmail or Calendar or display credentials.'));
  const list = element('div', undefined, 'integration-list');
  (dashboardConfig?.integrations ?? []).forEach((integration) => {
    const row = element('div', undefined, 'integration');
    const description = element('div');
    description.append(element('strong', integration.name), element('div', integration.detail, 'muted'));
    row.append(description, element('span', integration.configured ? 'Configured' : 'Not configured', `badge ${integration.configured ? 'completed' : ''}`));
    list.append(row);
  });
  panel.append(list, element('h3', 'Registered tools'));
  const tools = element('div', undefined, 'integration-list');
  (dashboardConfig?.tools ?? []).forEach((tool) => {
    const row = element('div', undefined, 'integration');
    row.append(element('strong', tool.name), element('span', tool.risk, 'badge'));
    tools.append(row);
  });
  panel.append(tools);
  workspace.append(panel);
}

async function renderLogs() {
  const panel = element('section', undefined, 'panel stack');
  panel.append(element('h2', 'Execution events'));
  const status = element('div', 'Loading event log…', 'status');
  const list = element('div', undefined, 'event-list');
  panel.append(status, list);
  workspace.append(panel);
  try {
    const result = await api<{ executions: Execution[] }>('/api/dashboard/executions?pageSize=25');
    const traces = await Promise.all(result.executions.map(async (execution) =>
      api<Execution>(`/api/dashboard/executions/${execution.id}`)));
    const events = traces.flatMap((trace) => trace.events.map((event) => ({ ...event, requestText: trace.requestText })))
      .sort((left, right) => new Date(right.timestamp).getTime() - new Date(left.timestamp).getTime());
    status.textContent = `${events.length} events from the latest ${traces.length} executions`;
    events.forEach((event) => {
      const row = element('div', undefined, 'event-item');
      row.append(
        element('span', event.stage, 'event-stage'),
        element('span', event.status, `badge ${event.status}`),
        element('span', `${event.requestText} · ${new Date(event.timestamp).toLocaleString()}`),
      );
      list.append(row);
    });
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : 'Could not load event logs.';
    status.classList.add('error');
  }
}

void fetch('/health')
  .then((response) => {
    if (!response.ok) throw new Error('API unavailable');
    const dot = byId<HTMLSpanElement>('api-dot');
    dot.classList.remove('offline');
    dot.classList.add('good');
    dot.title = 'API online';
  })
  .catch(() => {
    const dot = byId<HTMLSpanElement>('api-dot');
    dot.classList.remove('good');
    dot.classList.add('offline');
    dot.title = 'API unavailable';
  });

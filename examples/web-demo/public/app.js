// In-memory board state. No network calls, no storage: the demo is fully deterministic.
const state = [
  { id: 1, title: 'Onboarding checklist redesign', column: 'done', tag: 'design' },
  { id: 2, title: 'Billing webhooks retry logic', column: 'done', tag: 'backend' },
  { id: 3, title: 'Weekly digest email template', column: 'doing', tag: 'growth' },
  { id: 4, title: 'Dark mode for mobile', column: 'doing', tag: 'mobile' },
  { id: 5, title: 'SSO for enterprise workspaces', column: 'blocked', tag: 'security' },
];
const next = { doing: 'done', blocked: 'doing', done: 'done' };
let nextId = 6;

function render() {
  for (const column of ['done', 'doing', 'blocked']) {
    const el = document.getElementById(column);
    el.replaceChildren(
      ...state
        .filter((t) => t.column === column)
        .map((t) => {
          const card = document.createElement('div');
          card.className = 'task';
          card.dataset.testid = 'task';
          const label = document.createElement('span');
          label.textContent = t.title + ' ';
          const tag = document.createElement('span');
          tag.className = 'tag';
          tag.textContent = t.tag;
          label.append(tag);
          card.append(label);
          if (column !== 'done') {
            const advance = document.createElement('button');
            advance.textContent = '→';
            advance.title = 'Move forward';
            advance.addEventListener('click', () => {
              t.column = next[t.column];
              render();
            });
            card.append(advance);
          }
          return card;
        }),
    );
  }
  const shipped = state.filter((t) => t.column === 'done').length;
  document.getElementById('stats').textContent =
    `${shipped} shipped · ${state.length} updates this week`;
}

document.getElementById('composer').addEventListener('submit', (event) => {
  event.preventDefault();
  const input = document.getElementById('task-input');
  const title = input.value.trim();
  if (!title) return;
  state.push({ id: nextId++, title, column: 'doing', tag: 'new' });
  input.value = '';
  render();
});

render();

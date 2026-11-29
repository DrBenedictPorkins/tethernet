const $ = (s) => document.querySelector(s);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };

let me = null;

function renderStatus(status, pairing) {
  const box = $('#status');
  box.className = `status ${status.state}`;
  box.replaceChildren();
  const line = el('div');
  if (status.state === 'connected') {
    line.append('Connected to ', el('b', null, status.name), ` · port ${status.port} · pid ${status.pid}`);
  } else if (status.state === 'searching') {
    line.append(el('b', null, `Looking for ${status.name}`), ' · resumes when it starts');
  } else if (status.state === 'error') {
    line.append(el('b', null, status.message));
  } else if (status.state === 'disconnected') {
    line.append(el('b', null, status.reason), ' · reconnecting');
  } else {
    line.append(pairing ? `Paired with ${pairing.name}` : 'Not paired. Pick the server whose code matches Claude.');
  }
  box.append(line);
  if (pairing) {
    const forget = el('button', 'ghost', 'Forget pairing');
    forget.onclick = async () => { await chrome.runtime.sendMessage({ type: 'forget' }); refresh(); };
    box.append(forget);
  }
}

function serverRow(s, pairing) {
  const row = el('div', 'row');
  row.append(el('div', null, s.name), el('div', 'sub', `port ${s.port} · pid ${s.pid} · ${s.cwd}`));
  const act = el('div', 'act');
  if (s.connectedTo === me) act.append(el('span', 'tag ok', 'connected here'));
  else if (s.connectedTo) act.append(el('span', 'tag', `in use by Chrome ${s.connectedTo}`));
  else {
    const code = el('span', 'code', s.code);
    const btn = el('button', null, pairing && pairing.serverKey === s.serverKey ? 'Re-pair' : 'Pair');
    btn.onclick = async () => {
      btn.disabled = true;
      const r = await chrome.runtime.sendMessage({ type: 'pair', port: s.port, code: s.code });
      $('#err').hidden = r.ok;
      if (!r.ok) $('#err').textContent = `Pairing failed: ${r.error}`;
      refresh();
    };
    act.append(code, ' ', btn);
  }
  row.append(act);
  return row;
}

async function refresh() {
  $('#list').replaceChildren(el('div', 'tag', 'Scanning…'));
  const r = await chrome.runtime.sendMessage({ type: 'scan' });
  me = r.instanceId;
  $('#me').textContent = `Chrome ${me}`;
  renderStatus(r.status, r.pairing);
  const list = $('#list');
  list.replaceChildren();
  for (const s of r.servers) {
    if (s.kind === 'tethernet') list.append(serverRow(s, r.pairing));
    else if (s.kind === 'other') {
      const row = el('div', 'row other');
      row.append(el('div', null, `Port ${s.port}`), el('div', 'sub', 'held by another app'));
      list.append(row);
    }
  }
  if (!list.children.length) list.append(el('div', 'tag', 'No Tethernet servers running.'));
  $('#free').textContent = `${r.servers.filter((s) => s.kind === 'closed').length} ports free`;
}

chrome.runtime.onMessage.addListener((m) => { if (m.type === 'status') refresh(); });
$('#rescan').onclick = refresh;
refresh();

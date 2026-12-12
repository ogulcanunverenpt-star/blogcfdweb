/* RedShoe lobby: lists online players, sends/accepts 1v1 invites and starts the match. */
(function () {
  const TOKEN_KEY = 'redshoe.token';
  const token = localStorage.getItem(TOKEN_KEY);
  if (!token) { location.replace('/'); return; }

  const $ = (id) => document.getElementById(id);
  const statusText = $('statusText');
  const inviteBox = $('inviteBox');
  const inviteText = $('inviteText');
  const playerList = $('playerList');
  const emptyText = $('emptyText');
  const chatLog = $('chatLog');
  const chatForm = $('chatForm');
  const chatInput = $('chatInput');

  let me = null;
  let pendingInvite = null;
  let chatKey = null;
  let nick = '';

  // Display name is in the JWT payload; decode it without verifying (the server verifies).
  try {
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    nick = payload.name || 'Oyuncu';
  } catch (_) { nick = 'Oyuncu'; }

  const socket = io({ auth: { token } });

  function setStatus(text) { statusText.textContent = text; }

  function renderUsers(users) {
    playerList.textContent = '';
    const others = users.filter((u) => u.id !== socket.id);
    emptyText.classList.toggle('hidden', others.length > 0);
    for (const u of others) {
      const row = document.createElement('li');
      row.className = 'player';
      const name = document.createElement('span');
      name.textContent = u.name + (u.busy ? ' (maçta)' : '');
      const btn = document.createElement('button');
      btn.textContent = 'Davet et';
      btn.disabled = !!u.busy;
      btn.addEventListener('click', () => {
        socket.emit('lobby_invite', u.id);
        setStatus(`${u.name} davet edildi…`);
      });
      row.append(name, btn);
      playerList.appendChild(row);
    }
  }

  function showInvite(text, handlers) {
    inviteText.textContent = text;
    inviteBox.classList.remove('hidden');
    $('acceptBtn').onclick = handlers.accept;
    $('declineBtn').onclick = handlers.decline;
  }

  function hideInvite() { inviteBox.classList.add('hidden'); pendingInvite = null; }

  function addChat(nickname, msg) {
    const line = document.createElement('div');
    const who = document.createElement('b');
    who.textContent = nickname + ': ';
    line.append(who, document.createTextNode(msg));
    chatLog.appendChild(line);
    chatLog.scrollTop = chatLog.scrollHeight;
  }

  socket.on('connect', () => {
    setStatus('Lobiye bağlandı');
    socket.emit('lobby_join', { token });
    socket.emit('chat_join', { token });
  });

  socket.on('connect_error', (err) => {
    setStatus('Bağlanamadı: ' + err.message);
    if (/auth|token|unauthorized/i.test(err.message)) {
      localStorage.removeItem(TOKEN_KEY);
      setTimeout(() => location.replace('/'), 1500);
    }
  });

  socket.on('lobby_users', (users) => renderUsers(users || []));

  socket.on('invite_received', (data) => {
    pendingInvite = data;
    showInvite(`${data.fromName} sizi 1v1 maça davet ediyor`, {
      accept: () => {
        socket.emit('match_respond', { matchId: data.matchId, accept: true });
        setStatus('Maç hazırlanıyor…');
        hideInvite();
      },
      decline: () => {
        socket.emit('match_respond', { matchId: data.matchId, accept: false });
        hideInvite();
      },
    });
  });

  socket.on('invite_declined', () => {
    setStatus('Davet reddedildi');
  });

  socket.on('invite_cancelled', () => {
    hideInvite();
    setStatus('Davet iptal edildi');
  });

  socket.on('lobby_error', (message) => {
    setStatus(message || 'Bir hata oluştu');
  });

  socket.on('match_start', (data) => {
    // The game client auto-joins only when these are set; see game/assets.
    localStorage.setItem('userNickname', nick);
    const sep = data.url.includes('?') ? '&' : '?';
    location.href = data.url + sep + 'auto=1';
  });

  socket.on('chat_ready', (data) => {
    chatKey = CryptoJS.SHA1('chat:lobby').toString() + data.passphrase;
    chatInput.disabled = false;
    $('chatSend').disabled = false;
  });

  socket.on('chat_message', (data) => {
    if (!chatKey) return;
    try {
      const plain = CryptoJS.AES.decrypt(data.ciphertext, chatKey).toString(CryptoJS.enc.Utf8);
      const msg = JSON.parse(plain);
      addChat(msg.nick || '?', msg.msg || '');
    } catch (_) { /* ignore messages we cannot decrypt */ }
  });

  chatForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = chatInput.value.trim();
    if (!text || !chatKey) return;
    const cipher = CryptoJS.AES.encrypt(JSON.stringify({ nick, msg: text }), chatKey).toString();
    socket.emit('chat_send', cipher);
    chatInput.value = '';
  });

  $('leaveBtn').addEventListener('click', () => {
    socket.disconnect();
    location.href = '/';
  });
})();

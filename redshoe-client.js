/* RedShoe client: login gate, API calls, realtime socket and end-to-end encryption.
   Served from the same origin as server/index.js, so REDSHOE_API stays empty there. */
(() => {
  const API = (window.REDSHOE_API || '').replace(/\/$/, '');
  const TOKEN_KEY = 'redshoe.token';
  const offline = location.protocol === 'file:';
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const PBKDF2_ITERATIONS = 210000;

  const loadScript = src => new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error(`Script yüklenemedi: ${src}`));
    document.head.append(s);
  });

  const listeners = {};

  /* ---------- WebCrypto helpers ----------
     Conversation key: random AES-256-GCM key. Each member gets a copy wrapped with an
     ECDH(P-256) shared secret (HKDF -> AES-GCM). The private key is stored only inside the PIN vault. */
  const b64 = buf => {
    let s = '';
    for (const x of new Uint8Array(buf)) s += String.fromCharCode(x);
    return btoa(s);
  };
  const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));

  async function deriveWrap(priv, pubJwk) {
    const pub = await crypto.subtle.importKey('jwk', pubJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: pub }, priv, 256);
    const hkdf = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode('redshoe-conv-v1') },
      hkdf, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }

  async function wrapKey(rawKey, priv, pubJwk) {
    const wrap = await deriveWrap(priv, pubJwk);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, wrap, rawKey);
    return `${b64(iv)}.${b64(ct)}`;
  }

  async function unwrapConvKey(wrapped, priv, pubJwk) {
    const [ivS, ctS] = wrapped.split('.');
    const wrap = await deriveWrap(priv, pubJwk);
    const raw = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(ivS) }, wrap, unb64(ctS));
    return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  }

  async function encryptText(text, key) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify({ v: 2, t: text })));
    return `rs2:${b64(iv)}.${b64(ct)}`;
  }

  async function decryptText(ciphertext, key) {
    if (!key || !ciphertext || !ciphertext.startsWith('rs2:')) return null;
    try {
      const [ivS, ctS] = ciphertext.slice(4).split('.');
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(ivS) }, key, unb64(ctS));
      const obj = JSON.parse(dec.decode(plain));
      return obj && obj.v === 2 ? obj.t : null;
    } catch { return null; }
  }

  async function pinKey(pin, salt) {
    const base = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }

  async function sealWithPin(pin, data) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await pinKey(pin, salt), data);
    return { salt: b64(salt), iv: b64(iv), ct: b64(ct) };
  }

  async function openWithPin(pin, sealed) {
    return crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: unb64(sealed.iv) }, await pinKey(pin, unb64(sealed.salt)), unb64(sealed.ct));
  }

  const assertPin = pin => {
    if (!/^\d{4,6}$/.test(pin || '')) throw new Error('PIN 4 ila 6 rakamdan oluşmalı.');
  };

  const RS = {
    API, offline,
    user: null,
    socket: null,
    conversations: [],
    cache: {},          // conversationId -> messages (ascending, ciphertext kept)
    plain: {},          // messageId -> decrypted text (null when it cannot be opened)
    active: null,       // conversation currently open in Messages
    gatePromise: null,
    priv: null,         // ECDH private key, present only while Messages is unlocked
    pubJwk: null,
    convKeys: {},       // conversationId -> Promise<CryptoKey | null>

    get token() { return localStorage.getItem(TOKEN_KEY) || ''; },
    setToken(t) { t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY); },

    on(type, fn) {
      (listeners[type] ||= new Set()).add(fn);
      return () => listeners[type].delete(fn);
    },
    emit(type, data) { (listeners[type] || []).forEach(fn => fn(data)); },

    async request(path, { method = 'GET', body } = {}) {
      let res;
      try {
        res = await fetch(`${API}/api${path}`, {
          method,
          headers: { 'Content-Type': 'application/json', ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}) },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      } catch { throw new Error('Sunucuya bağlanılamadı.'); }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const err = new Error(res.status === 429 ? 'Çok fazla deneme. Biraz bekleyin.' : (data.error || 'İstek başarısız.'));
        err.status = res.status;
        throw err;
      }
      return data;
    },

    /* Resolves with the signed-in user. Shows the login gate until someone gets in. */
    gate() {
      if (offline) return Promise.resolve(null);
      if (!this.gatePromise) {
        this.gatePromise = (async () => {
          if (this.token) {
            try { this.user = (await this.request('/auth/me')).user; }
            catch (e) { if (e.status === 401) this.setToken(''); }
          }
          if (!this.user) await new Promise(resolve => this.showGate(resolve));
          await this.connect();
          return this.user;
        })().finally(() => { this.gatePromise = null; });
      }
      return this.gatePromise;
    },

    logout() {
      this.calls.teardown();
      this.lockVault();
      this.setToken('');
      this.user = null;
      this.socket?.disconnect();
      this.socket = null;
      this.conversations = [];
      this.cache = {};
      this.emit('conversations');
    },

    /* ---------- realtime ---------- */
    async connect() {
      if (this.socket) return;
      try {
        await loadScript(`${API}/socket.io/socket.io.js`);
      } catch (e) { console.warn('[redshoe]', e.message); return; }
      this.socket = io(API || undefined, { auth: { token: this.token } });
      this.socket.on('connect_error', e => console.warn('[redshoe] socket:', e.message));
      this.socket.on('conversation:new', conv => {
        this.upsert(conv);
        this.socket.emit('conversation:join', conv.id);
        this.emit('conversations');
      });
      this.socket.on('message:new', msg => this.receive(msg));
      this.socket.on('call:incoming', data => this.calls.onIncoming(data));
      this.socket.on('call:declined', data => this.calls.onDeclined(data));
      this.socket.on('call:ended', data => this.calls.onEnded(data));
      await this.refreshConversations();
    },

    async refreshConversations() {
      const { conversations } = await this.request('/conversations');
      this.conversations = conversations;
      conversations.forEach(c => this.socket?.emit('conversation:join', c.id));
      this.emit('conversations');
    },

    upsert(conv) {
      const i = this.conversations.findIndex(c => c.id === conv.id);
      if (i >= 0) this.conversations[i] = conv; else this.conversations.unshift(conv);
    },

    /* Every incoming message lands in the cache, whether or not Messages is open.
       Messages from other people also raise a notification unless that thread is on screen. */
    async receive(msg) {
      const list = (this.cache[msg.conversationId] ||= []);
      if (list.some(m => m.id === msg.id)) return;
      list.push(msg);
      await this.decryptConv(msg.conversationId);
      if (msg.senderId !== this.user?.id && this.active !== msg.conversationId) this.notify(msg);
      this.emit('message', msg);
    },

    notify(msg) {
      const conv = this.conversations.find(c => c.id === msg.conversationId);
      const sender = conv?.members.find(m => m.id === msg.senderId)?.name || 'Yeni mesaj';
      const title = conv && conv.type === 'group' ? `${this.title(conv)} · ${sender}` : sender;
      if (typeof Toast === 'function') Toast(`${title}: ${this.text(msg)}`);
    },

    /* Plain text for a cached message, or a lock placeholder until it has been opened. */
    text(msg) {
      const t = this.plain[msg.id];
      return typeof t === 'string' ? t : '🔒 Şifreli mesaj';
    },

    /* ---------- conversations & messages ---------- */
    title(conv) {
      if (conv.title) return conv.title;
      const others = conv.members.filter(m => m.id !== this.user?.id);
      return others.map(m => m.name).join(', ') || 'Sohbet';
    },

    async loadMessages(convId) {
      const { messages } = await this.request(`/conversations/${convId}/messages`);
      const byId = new Map([...(this.cache[convId] || []), ...messages].map(m => [m.id, m]));
      this.cache[convId] = [...byId.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      await this.decryptConv(convId);
      return this.cache[convId];
    },

    async send(convId, text) {
      const conv = this.conversations.find(c => c.id === convId);
      const key = conv && await this.convKey(conv);
      if (!key) throw new Error('Bu sohbetin anahtarı yok. Mesajlar PIN ile açık olmalı.');
      const { message } = await this.request(`/conversations/${convId}/messages`, {
        method: 'POST',
        body: { ciphertext: await encryptText(text, key) },
      });
      await this.receive(message);
      return message;
    },

    /* members: user objects from search (with publicKey). Generates the conversation key in
       the browser and wraps a copy for every participant, including the creator. */
    async createConversation({ type, members, title }) {
      if (!this.priv) throw new Error('Mesajlar PIN ile açılmadan sohbet oluşturulamaz.');
      const missing = members.find(m => !m.publicKey);
      if (missing) throw new Error(`${missing.name} henüz Mesajlar'ı açmamış.`);
      const convKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
      const rawKey = new Uint8Array(await crypto.subtle.exportKey('raw', convKey));
      const people = [{ id: this.user.id, publicKey: this.pubJwk }, ...members];
      const keys = {};
      for (const p of people) keys[p.id] = await wrapKey(rawKey, this.priv, p.publicKey);
      const { conversation } = await this.request('/conversations', {
        method: 'POST',
        body: { type, memberIds: members.map(m => m.id), title, keys },
      });
      this.upsert(conversation);
      this.socket?.emit('conversation:join', conversation.id);
      this.emit('conversations');
      return conversation;
    },

    searchUsers(q) {
      return this.request(`/users/search?q=${encodeURIComponent(q)}`).then(d => d.users);
    },

    /* ---------- PIN vault ----------
       The ECDH private key lives in localStorage, sealed with PBKDF2(PIN) + AES-GCM.
       It is only held in memory while Messages is unlocked. */
    vaultKey() { return `redshoe.vault.${this.user?.id}`; },

    hasVault() { return !!this.user && !!localStorage.getItem(this.vaultKey()); },

    async createVault(pin) {
      assertPin(pin);
      const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey', 'deriveBits']);
      const privJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
      const { x, y } = await crypto.subtle.exportKey('jwk', pair.publicKey);
      const pub = { kty: 'EC', crv: 'P-256', x, y };
      const sealed = await sealWithPin(pin, enc.encode(JSON.stringify(privJwk)));
      await this.request('/auth/public-key', { method: 'PUT', body: { publicKey: pub } });
      localStorage.setItem(this.vaultKey(), JSON.stringify({ v: 1, pub, ...sealed }));
      this.user.publicKey = pub;
      this.priv = pair.privateKey;
      this.pubJwk = pub;
      this.convKeys = {};
      await this.decryptAll();
    },

    async unlock(pin) {
      const vault = JSON.parse(localStorage.getItem(this.vaultKey()) || 'null');
      if (!vault) throw new Error('Anahtar bulunamadı. Yeni PIN oluşturun.');
      let privJwk;
      try {
        privJwk = JSON.parse(dec.decode(await openWithPin(pin, vault)));
      } catch { throw new Error('PIN yanlış.'); }
      this.priv = await crypto.subtle.importKey('jwk', privJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
      this.pubJwk = vault.pub;
      this.convKeys = {};
      const sp = this.user.publicKey;
      if (!sp || sp.x !== vault.pub.x || sp.y !== vault.pub.y) {
        await this.request('/auth/public-key', { method: 'PUT', body: { publicKey: vault.pub } });
        this.user.publicKey = vault.pub;
      }
      await this.decryptAll();
    },

    lockVault() {
      this.priv = null;
      this.pubJwk = null;
      this.convKeys = {};
      this.plain = {};
    },

    resetVault() {
      if (this.user) localStorage.removeItem(this.vaultKey());
      this.lockVault();
    },

    /* The conversation key for this viewer, or null while locked / not wrapped for us. */
    convKey(conv) {
      if (!this.priv || !conv.wrappedKey) return Promise.resolve(null);
      return (this.convKeys[conv.id] ||= (async () => {
        const creator = conv.members.find(m => m.id === conv.createdBy);
        if (!creator?.publicKey) return null;
        return unwrapConvKey(conv.wrappedKey, this.priv, creator.publicKey);
      })());
    },

    async decryptConv(convId) {
      const conv = this.conversations.find(c => c.id === convId);
      if (!conv || !this.priv) return;
      const key = await this.convKey(conv);
      if (!key) return;
      for (const m of this.cache[convId] || []) {
        if (!(m.id in this.plain)) this.plain[m.id] = await decryptText(m.ciphertext, key);
      }
    },

    async decryptAll() {
      for (const c of this.conversations) await this.decryptConv(c.id);
      this.emit('message');
    },

    /* ---------- login gate ---------- */
    showGate(done) {
      if (!document.getElementById('rs-gate-style')) {
        document.head.append(el('style', { id: 'rs-gate-style' }, GATE_CSS));
      }
      const gate = el('div', { id: 'rs-gate' }, GATE_HTML);
      document.body.append(gate);
      const q = s => gate.querySelector(s);
      let mode = 'login';
      const fields = {
        login: ['email', 'password'],
        signup: ['name', 'email', 'password', 'password2'],
        guest: ['name'],
      };
      const labels = {
        name: ['Ad', 'text', 'Adınız'], email: ['E-posta', 'email', 'ornek@mail.com'],
        password: ['Şifre', 'password', 'En az 6 karakter'], password2: ['Şifre (tekrar)', 'password', ''],
      };
      const render = () => {
        gate.querySelectorAll('[data-mode]').forEach(b => b.classList.toggle('on', b.dataset.mode === mode));
        q('[data-fields]').innerHTML = fields[mode].map(f => `
          <label class="rs-f"><span>${labels[f][0]}${mode === 'guest' ? ' (isteğe bağlı)' : ''}</span>
          <input name="${f}" type="${labels[f][1]}" placeholder="${labels[f][2]}" autocomplete="${f === 'password' ? 'current-password' : f}"></label>`).join('');
        q('[data-submit]').textContent = { login: 'Giriş Yap', signup: 'Kayıt Ol', guest: 'Misafir Olarak Devam' }[mode];
        q('[data-err]').textContent = '';
      };
      gate.querySelectorAll('[data-mode]').forEach(b => b.addEventListener('click', () => { mode = b.dataset.mode; render(); }));
      q('form').addEventListener('submit', async e => {
        e.preventDefault();
        const data = Object.fromEntries(new FormData(e.target));
        const btn = q('[data-submit]');
        btn.disabled = true;
        q('[data-err]').textContent = '';
        try {
          const path = { login: '/auth/login', signup: '/auth/register', guest: '/auth/guest' }[mode];
          const res = await this.request(path, { method: 'POST', body: data });
          this.setToken(res.token);
          this.user = res.user;
          gate.remove();
          done(res.user);
        } catch (err) {
          q('[data-err]').textContent = err.message;
        } finally { btn.disabled = false; }
      });
      render();
      setTimeout(() => gate.querySelector('input')?.focus(), 60);
    },
  };

  /* Tiny DOM helper for this file only. */
  function el(tag, attrs, html) {
    const node = document.createElement(tag);
    Object.entries(attrs || {}).forEach(([k, v]) => node.setAttribute(k, v));
    if (html !== undefined) node.innerHTML = html;
    return node;
  }

  const GATE_CSS = `
    #rs-gate{position:fixed;inset:0;z-index:99999;display:grid;place-items:center;
      background:radial-gradient(circle at 30% 20%,#ff5e5b,#7a1b3a 55%,#1b0b1f);
      font:14px -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",sans-serif;color:#fff}
    #rs-gate .card{width:min(360px,calc(100vw - 32px));padding:28px 26px;border-radius:22px;
      background:rgba(28,28,30,.55);backdrop-filter:blur(30px) saturate(1.6);-webkit-backdrop-filter:blur(30px) saturate(1.6);
      box-shadow:0 30px 80px rgba(0,0,0,.45),inset 0 0 0 .5px rgba(255,255,255,.18)}
    #rs-gate .logo{display:flex;align-items:center;gap:10px;justify-content:center;margin-bottom:18px}
    #rs-gate .logo b{font-size:22px;letter-spacing:.2px}
    #rs-gate .tabs{display:flex;background:rgba(0,0,0,.25);border-radius:10px;padding:3px;margin-bottom:16px}
    #rs-gate .tabs button{flex:1;border:0;background:none;color:#fff;opacity:.7;padding:7px 0;border-radius:8px;font:inherit;font-size:12.5px;cursor:pointer}
    #rs-gate .tabs button.on{background:rgba(255,255,255,.2);opacity:1;font-weight:600}
    #rs-gate .rs-f{display:block;margin-bottom:10px;font-size:12px;opacity:.9}
    #rs-gate .rs-f span{display:block;margin-bottom:4px}
    #rs-gate input{width:100%;box-sizing:border-box;border:0;border-radius:9px;padding:9px 11px;font:inherit;
      background:rgba(255,255,255,.14);color:#fff;outline:none}
    #rs-gate input::placeholder{color:rgba(255,255,255,.5)}
    #rs-gate input:focus{box-shadow:0 0 0 2px rgba(255,255,255,.4)}
    #rs-gate .go{width:100%;margin-top:6px;border:0;border-radius:10px;padding:10px;background:#0a84ff;color:#fff;font:inherit;font-weight:600;cursor:pointer}
    #rs-gate .go:disabled{opacity:.6}
    #rs-gate .err{min-height:18px;margin-top:10px;font-size:12px;color:#ffd1cf;text-align:center}
    @media (max-width:480px){#rs-gate .card{padding:22px 18px}}`;

  const GATE_HTML = `
    <div class="card">
      <div class="logo">
        <svg width="34" height="34" viewBox="0 0 34 34" aria-hidden="true"><rect width="34" height="34" rx="9" fill="#fff"/>
          <path d="M9 22c4-1 5-5 8-8s6-4 8-4c-1 3-3 7-6 9s-6 3-10 3z" fill="#e0245e"/></svg>
        <b>RedShoe</b>
      </div>
      <div class="tabs">
        <button type="button" data-mode="login">Giriş</button>
        <button type="button" data-mode="signup">Kayıt</button>
        <button type="button" data-mode="guest">Misafir</button>
      </div>
      <form autocomplete="on">
        <div data-fields></div>
        <button class="go" type="submit" data-submit></button>
        <div class="err" data-err></div>
      </form>
    </div>`;

  /* ---------- Calls ----------
     The socket relays invites (server call:* events). Media flows peer-to-peer over PeerJS:
     the caller opens a Peer and sends its id; the callee accepts and calls that id with its
     stream, and the caller answers with its own stream. Calls are 1:1 only. */
  const PEERJS_SRC = 'https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js';
  const RING_MS = 30000;
  const fmtClock = ms => {
    const s = Math.floor(ms / 1000);
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  };

  RS.calls = {
    peer: null, peerReady: null, local: null, remote: null, call: null,
    current: null,   // { role, withId, withName, kind, connected, since }
    incoming: null,  // { fromUserId, fromName, peerId, kind }
    notice: '', noticeTimer: null, ringTimer: null, clock: null, ui: null,

    async ensurePeer() {
      if (this.peer && !this.peer.destroyed) return this.peerReady;
      await loadScript(PEERJS_SRC);
      const secure = location.protocol === 'https:';
      const peer = new Peer(undefined, {
        host: location.hostname, port: Number(location.port) || (secure ? 443 : 80), path: '/peerjs', secure,
      });
      this.peer = peer;
      peer.on('call', mc => this.onCall(mc));
      this.peerReady = new Promise((resolve, reject) => {
        peer.on('open', resolve);
        peer.on('error', reject);
      });
      return this.peerReady;
    },

    async media(kind) {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('Arama için güvenli bağlantı (HTTPS) gerekir.');
      try {
        return await navigator.mediaDevices.getUserMedia({ audio: true, video: kind === 'video' });
      } catch { throw new Error('Mikrofon veya kamera erişimi verilmedi.'); }
    },

    /* Conversation-based entry point used by Messages and FaceTime. */
    startWith(conv, kind = 'audio') {
      if (!conv || conv.type !== 'dm') return this.say('Arama şimdilik birebir sohbetlerde çalışır.');
      const other = conv.members.find(m => m.id !== RS.user?.id);
      if (!other) return;
      return this.start({ id: other.id, name: RS.title(conv) }, kind).catch(e => this.say(e.message));
    },

    async start(user, kind) {
      if (!RS.socket) throw new Error('Sunucuya bağlı değilsiniz.');
      if (this.current || this.incoming) throw new Error('Zaten bir görüşmedesiniz.');
      this.local = await this.media(kind);
      try { await this.ensurePeer(); }
      catch { this.stopLocal(); throw new Error('Arama servisine bağlanılamadı.'); }
      this.current = { role: 'caller', withId: user.id, withName: user.name, kind, connected: false };
      this.ringTimer = setTimeout(() => this.unanswered(), RING_MS);
      this.renderUI();
      RS.socket.emit('call:invite', { toUserId: user.id, peerId: this.peer.id, kind }, ack => {
        if (ack && !ack.ok) this.finish(ack.error || 'Arama gönderilemedi.');
      });
    },

    /* Caller side: the callee dials our peer id, so answer with our stream. */
    onCall(mc) {
      if (!this.current || this.current.role !== 'caller' || !this.local) return mc.close();
      mc.answer(this.local);
      this.attach(mc);
    },

    async accept() {
      const inc = this.incoming;
      if (!inc) return;
      this.incoming = null;
      try {
        this.local = await this.media(inc.kind);
        await this.ensurePeer();
      } catch (e) {
        this.stopLocal();
        RS.socket?.emit('call:decline', { toUserId: inc.fromUserId });
        return this.say(e.message);
      }
      this.current = { role: 'callee', withId: inc.fromUserId, withName: inc.fromName, kind: inc.kind, connected: false };
      this.ringTimer = setTimeout(() => this.unanswered(), RING_MS);
      this.attach(this.peer.call(inc.peerId, this.local));
      this.renderUI();
    },

    decline() {
      const inc = this.incoming;
      if (!inc) return;
      this.incoming = null;
      RS.socket?.emit('call:decline', { toUserId: inc.fromUserId });
      this.renderUI();
    },

    end() {
      if (this.current) RS.socket?.emit('call:end', { toUserId: this.current.withId });
      this.finish();
    },

    attach(mc) {
      this.call = mc;
      mc.on('stream', stream => { this.remote = stream; this.connected(); });
      mc.on('close', () => { if (this.call === mc) this.finish('Görüşme sona erdi.'); });
      mc.on('error', () => { if (this.call === mc) this.finish('Bağlantı kurulamadı.'); });
    },

    connected() {
      if (!this.current) return;
      clearTimeout(this.ringTimer);
      if (!this.current.connected) {
        this.current.connected = true;
        this.current.since = Date.now();
        this.clock = setInterval(() => this.renderUI(), 1000);
      }
      this.renderUI();
    },

    unanswered() {
      if (!this.current || this.current.connected) return;
      this.end();
      this.say('Yanıt yok.');
    },

    /* Server events */
    onIncoming(data) {
      if (this.current || this.incoming) return RS.socket?.emit('call:decline', { toUserId: data.fromUserId });
      this.incoming = data;
      this.renderUI();
    },
    onDeclined({ fromUserId } = {}) {
      if (this.current?.role === 'caller' && this.current.withId === fromUserId) this.finish('Arama reddedildi.');
    },
    onEnded({ fromUserId } = {}) {
      if (this.incoming?.fromUserId === fromUserId) { this.incoming = null; this.renderUI(); }
      if (this.current?.withId === fromUserId) this.finish('Görüşme sona erdi.');
    },

    toggle(kind) {
      const track = kind === 'audio' ? this.local?.getAudioTracks()[0] : this.local?.getVideoTracks()[0];
      if (!track) return;
      track.enabled = !track.enabled;
      this.renderUI();
    },

    finish(reason = '') {
      clearTimeout(this.ringTimer);
      clearInterval(this.clock);
      const mc = this.call;
      this.call = null;
      this.current = null;
      this.remote = null;
      try { mc?.close(); } catch { /* already closed */ }
      this.stopLocal();
      this.say(reason);
    },

    stopLocal() {
      this.local?.getTracks().forEach(t => t.stop());
      this.local = null;
    },

    say(msg) {
      this.notice = msg || '';
      clearTimeout(this.noticeTimer);
      if (msg) this.noticeTimer = setTimeout(() => { this.notice = ''; this.renderUI(); }, 4000);
      this.renderUI();
    },

    teardown() {
      this.finish();
      this.incoming = null;
      this.peer?.destroy();
      this.peer = null;
      this.peerReady = null;
      this.renderUI();
    },

    ensureUI() {
      if (this.ui) return this.ui;
      const wrap = el('div', {}, CALL_HTML);
      document.head.append(el('style', {}, CALL_CSS));
      document.body.append(wrap);
      const q = s => wrap.querySelector(s);
      this.ui = {
        root: q('#rs-call'), notice: q('#rs-call-notice'),
        incoming: q('[data-inc]'), active: q('[data-act]'),
        incName: q('[data-inc-name]'), incKind: q('[data-inc-kind]'),
        name: q('[data-name]'), status: q('[data-status]'), avatar: q('[data-avatar]'),
        remote: q('[data-remote]'), local: q('[data-local]'),
        mute: q('[data-mute]'), cam: q('[data-cam]'),
      };
      q('[data-accept]').onclick = () => this.accept();
      q('[data-decline]').onclick = () => this.decline();
      q('[data-end]').onclick = () => this.end();
      q('[data-mute]').onclick = () => this.toggle('audio');
      q('[data-cam]').onclick = () => this.toggle('video');
      return this.ui;
    },

    renderUI() {
      const ui = this.ensureUI();
      const inc = this.incoming, c = this.current;
      ui.root.hidden = !(inc || c);
      ui.incoming.hidden = !inc;
      ui.active.hidden = !c;
      ui.notice.hidden = !this.notice;
      ui.notice.textContent = this.notice;
      if (inc) {
        ui.incName.textContent = inc.fromName;
        ui.incKind.textContent = inc.kind === 'video' ? 'Görüntülü arama' : 'Sesli arama';
      }
      if (!c) return;
      const video = c.kind === 'video';
      const camOff = this.local?.getVideoTracks()[0]?.enabled === false;
      const micOff = this.local?.getAudioTracks()[0]?.enabled === false;
      ui.name.textContent = c.withName;
      ui.status.textContent = c.connected ? fmtClock(Date.now() - c.since) : (c.role === 'caller' ? 'Aranıyor…' : 'Bağlanıyor…');
      ui.avatar.textContent = c.withName.slice(0, 1).toUpperCase();
      ui.avatar.hidden = !!(video && this.remote?.getVideoTracks().length);
      if (ui.remote.srcObject !== this.remote) ui.remote.srcObject = this.remote || null;
      if (ui.local.srcObject !== this.local) ui.local.srcObject = this.local || null;
      ui.local.hidden = !video;
      ui.cam.hidden = !video;
      ui.cam.textContent = camOff ? 'Kamerayı aç' : 'Kamera';
      ui.mute.textContent = micOff ? 'Sesi aç' : 'Sessiz';
    },
  };

  const CALL_HTML = `
    <div id="rs-call" hidden>
      <div class="inc" data-inc hidden>
        <div class="avatar">?</div>
        <div class="nm" data-inc-name></div>
        <div class="kd" data-inc-kind></div>
        <div class="row"><button class="dec" data-decline>Reddet</button><button class="acc" data-accept>Kabul et</button></div>
      </div>
      <div class="act" data-act hidden>
        <video class="rv" data-remote autoplay playsinline></video>
        <video class="lv" data-local autoplay playsinline muted></video>
        <div class="avatar" data-avatar></div>
        <div class="info"><div class="nm" data-name></div><div class="kd" data-status></div></div>
        <div class="row"><button data-mute>Sessiz</button><button data-cam>Kamera</button><button class="dec" data-end>Bitir</button></div>
      </div>
    </div>
    <div id="rs-call-notice" hidden></div>`;

  const CALL_CSS = `
    #rs-call,#rs-call-notice{font:14px -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",sans-serif;color:#fff}
    #rs-call [hidden],#rs-call-notice[hidden]{display:none!important}
    #rs-call{position:fixed;inset:0;z-index:99998;background:#0b0b0d;display:grid;place-items:center}
    #rs-call .inc,#rs-call .act{position:relative;width:100%;height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px}
    #rs-call .nm{font-size:22px;font-weight:600}
    #rs-call .kd{font-size:13px;opacity:.75}
    #rs-call .avatar{width:120px;height:120px;border-radius:50%;background:linear-gradient(150deg,#3a3a45,#1a1a20);display:grid;place-items:center;font-size:48px;font-weight:600}
    #rs-call .act .avatar{position:relative;z-index:0}
    #rs-call .rv{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;background:#000}
    #rs-call .lv{position:absolute;right:14px;top:14px;width:130px;height:180px;object-fit:cover;border-radius:12px;background:#222;z-index:1}
    #rs-call .info{position:absolute;top:calc(env(safe-area-inset-top) + 24px);text-align:center;z-index:1;text-shadow:0 1px 4px rgba(0,0,0,.6)}
    #rs-call .row{display:flex;gap:14px;margin-top:8px}
    #rs-call .act .row{position:absolute;bottom:calc(env(safe-area-inset-bottom) + 36px);z-index:1}
    #rs-call button{min-width:88px;height:44px;border:0;border-radius:22px;padding:0 18px;background:rgba(255,255,255,.22);color:#fff;font:inherit;font-weight:600;cursor:pointer;backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px)}
    #rs-call .acc{background:#34c759}
    #rs-call .dec{background:#ff3b30}
    #rs-call-notice{position:fixed;top:18px;left:50%;transform:translateX(-50%);z-index:99999;max-width:90vw;padding:10px 16px;border-radius:12px;background:rgba(28,28,30,.92);box-shadow:0 8px 30px rgba(0,0,0,.35)}`;

  window.RS = RS;
})();

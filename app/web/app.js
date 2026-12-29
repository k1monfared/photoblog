/* Photoblog phone app.
 *
 * Every change is shown at once and saved to a queue on the phone (IndexedDB),
 * then sent to the server in order, retrying until the server confirms it.
 * The server saves it into the blog's files and publishes to GitHub after a
 * quiet minute. Nothing here ever waits for GitHub.
 */
(function () {
  'use strict';

  // ---------- small helpers ----------
  const $ = (s, r = document) => r.querySelector(s);
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'value') el.value = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid === null || kid === undefined || kid === false) continue;
      el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }
  const clone = (o) => JSON.parse(JSON.stringify(o));
  function uid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID().replace(/-/g, '');
    const a = new Uint8Array(16);
    (window.crypto || {}).getRandomValues ? crypto.getRandomValues(a) : a.forEach((_, i) => { a[i] = Math.random() * 256; });
    return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  const today = () => { const d = new Date(); return localDate(d); };
  function localDate(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  function niceDate(s) {
    if (!s) return '';
    const [y, m, d] = s.split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  }
  function ago(ts) {
    const s = Math.max(0, Date.now() / 1000 - ts);
    if (s < 45) return 'just now';
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return new Date(ts * 1000).toLocaleDateString();
  }
  function autogrow(t) { t.style.height = 'auto'; t.style.height = (t.scrollHeight + 2) + 'px'; }

  // ---------- IndexedDB ----------
  const DB_NAME = 'photoblog-app', DB_VERSION = 1;
  let dbp = null;
  function db() {
    if (!dbp) {
      dbp = new Promise((resolve, reject) => {
        const r = indexedDB.open(DB_NAME, DB_VERSION);
        r.onupgradeneeded = () => {
          const d = r.result;
          if (!d.objectStoreNames.contains('queue')) d.createObjectStore('queue', { keyPath: 'seq', autoIncrement: true });
          if (!d.objectStoreNames.contains('blobs')) d.createObjectStore('blobs');
          if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
        };
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
    }
    return dbp;
  }
  async function idb(store, mode, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const t = d.transaction(store, mode);
      const req = fn(t.objectStore(store));
      t.oncomplete = () => resolve(req && req.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  }
  const kvGet = (k) => idb('kv', 'readonly', (s) => s.get(k));
  const kvSet = (k, v) => idb('kv', 'readwrite', (s) => s.put(v, k));

  // ---------- state ----------
  let serverPosts = [];            // summaries from the server
  const full = new Map();          // slug -> full post from the server
  let queue = [];                  // [{seq, op}] changes not yet confirmed by the server
  let refs = {};                   // ref -> slug, for posts created on the phone
  let aliases = {};                // old slug -> new slug (date changes rename posts)
  let photomap = {};               // 'local:<upload>' -> server web path
  let failed = [];                 // changes the server refused
  let serverStatus = null, statusAt = 0;
  let offline = !navigator.onLine;
  let inflight = null, pumping = false, retryTimer = null, retryDelay = 0;
  let needLogin = false;
  const blobUrls = new Map();      // upload id or server web -> object URL

  function canon(key) {
    let k = key || '';
    if (k.startsWith('ref:') && refs[k.slice(4)]) k = refs[k.slice(4)];
    for (let i = 0; i < 20 && aliases[k]; i++) k = aliases[k];
    return k;
  }
  const mapPhoto = (w) => photomap[w] || w;

  function summarize(p) {
    const vis = (p.photos || []).filter((x) => !x.deleted);
    return { slug: p.slug, title: p.title || p.date, date: p.date, tags: p.tags || [], thumbnail: vis[0] ? vis[0].web : '',
      count: vis.length, deleted: !!p.deleted, local: !!p.local };
  }
  function upsertSummary(post) {
    const s = summarize(post);
    const i = serverPosts.findIndex((x) => x.slug === s.slug);
    if (i >= 0) serverPosts[i] = s; else serverPosts.push(s);
  }

  // apply a queued change to a copy of the post, the same way the server will
  function applyLocal(post, op) {
    const p = post;
    const find = (w) => p.photos.find((x) => x.web === w || x.web === mapPhoto(w) || mapPhoto(x.web) === mapPhoto(w));
    const visible = () => p.photos.filter((x) => !x.deleted);
    switch (op.type) {
      case 'update_post':
        for (const f of ['title', 'caption', 'date']) if (f in op) p[f] = op[f];
        if ('tags' in op) p.tags = op.tags;
        if (!p.title) p.title = p.date;
        break;
      case 'update_photo': { const x = find(op.photo); if (x && 'caption' in op) x.caption = op.caption; break; }
      case 'reorder_photos': {
        const hidden = p.photos.filter((x) => x.deleted);
        const ordered = op.order.map(find).filter(Boolean);
        if (ordered.length === visible().length) p.photos = ordered.concat(hidden);
        break;
      }
      case 'add_photos':
        for (const it of op.photos) p.photos.push({ web: 'local:' + it.upload, caption: it.caption || '', local: true });
        break;
      case 'delete_photo': { const x = find(op.photo); if (x) x.deleted = true; if (!visible().length) p.deleted = true; break; }
      case 'restore_photo': { const x = find(op.photo); if (x) delete x.deleted; delete p.deleted; break; }
      case 'delete_post': p.deleted = true; break;
      case 'restore_post': delete p.deleted; break;
    }
    return p;
  }
  function postFromCreate(op) {
    return { slug: 'ref:' + op.ref, title: op.title || op.date, date: op.date, caption: op.caption || '',
      tags: op.tags || ['photoblog'], local: true,
      photos: op.photos.map((it) => ({ web: 'local:' + it.upload, caption: it.caption || '', local: true })) };
  }
  function displayPost(key) {
    const c = canon(key);
    let post = null;
    if (!c.startsWith('ref:') && full.has(c)) post = clone(full.get(c));
    for (const item of queue) {
      const op = item.op;
      if (op.type === 'create_post') { if ('ref:' + op.ref === c) post = postFromCreate(op); continue; }
      if (post && canon(op.post) === c) post = applyLocal(post, op);
    }
    if (post) post.pending = queue.some((it) => it.op.type === 'create_post' ? 'ref:' + it.op.ref === c : canon(it.op.post) === c);
    return post;
  }
  function displayList() {
    const map = new Map(serverPosts.map((s) => [s.slug, { ...s }]));
    const touched = new Set();
    for (const item of queue) {
      const op = item.op;
      if (op.type === 'create_post') { touched.add('ref:' + op.ref); continue; }
      touched.add(canon(op.post));
    }
    for (const key of touched) {
      const p = displayPost(key);
      if (!p) continue;
      const s = summarize(p);
      s.pending = true;
      if (key !== p.slug) map.delete(key);
      map.set(key, { ...s, slug: key });
    }
    return Array.from(map.values()).sort((a, b) => (b.date + b.slug).localeCompare(a.date + a.slug));
  }

  // ---------- network ----------
  class NetError extends Error {}
  async function api(method, path, body, opts = {}) {
    const ctrl = new AbortController();
    const timer = opts.timeout === 0 ? null : setTimeout(() => ctrl.abort(), opts.timeout || 30000);
    let res;
    try {
      res = await fetch(path, {
        method, signal: ctrl.signal, credentials: 'same-origin',
        headers: body instanceof Blob ? { 'X-Filename': encodeURIComponent(opts.filename || 'photo.jpg') }
          : body ? { 'Content-Type': 'application/json' } : {},
        body: body instanceof Blob ? body : body ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      setOffline(true);
      throw new NetError(e.message || 'network');
    } finally { if (timer) clearTimeout(timer); }
    setOffline(false);
    let data = {};
    try { data = await res.json(); } catch (e) { /* not JSON */ }
    if (res.status === 401) { needLogin = true; showLogin(); throw new NetError('passcode needed'); }
    if (res.status >= 500) throw new NetError(data.error || `server error ${res.status}`);
    return { status: res.status, data };
  }
  function setOffline(v) { if (offline !== v) { offline = v; renderChip(); } }

  async function loadPosts() {
    try {
      const r = await api('GET', '/api/posts');
      if (r.status === 200) {
        serverPosts = r.data.posts;
        kvSet('posts', serverPosts);
        rerender('data');
      }
    } catch (e) { /* offline: keep cached list */ }
  }
  async function loadPost(slug) {
    if (!slug || slug.startsWith('ref:')) return;
    try {
      const r = await api('GET', '/api/posts/' + encodeURIComponent(slug));
      if (r.status === 200) {
        const p = r.data.post;
        if (p.slug !== slug) { aliases[slug] = p.slug; kvSet('aliases', aliases); }
        full.set(p.slug, p);
        kvSet('post:' + p.slug, p);
        upsertSummary(p);
        rerender('post');
      }
    } catch (e) { /* offline */ }
  }
  async function loadStatus() {
    try {
      const r = await api('GET', '/api/status', null, { timeout: 10000 });
      if (r.status === 200) { serverStatus = r.data; statusAt = Date.now() / 1000; renderChip(); renderSheetIfOpen(); }
    } catch (e) { /* offline */ }
  }

  // ---------- the queue ----------
  function mergeable(a, b) {
    if (a.type !== b.type || canon(a.post) !== canon(b.post)) return false;
    if (a.type === 'update_post') return true;
    if (a.type === 'update_photo') return mapPhoto(a.photo) === mapPhoto(b.photo);
    return false;
  }
  async function enqueue(op) {
    op.id = op.id || uid();
    const last = queue[queue.length - 1];
    if (last && last.seq !== inflight && mergeable(last.op, op)) {
      const { id, type, post, photo, ...fields } = op;
      Object.assign(last.op, fields);
      await idb('queue', 'readwrite', (s) => s.put(last));
    } else {
      const item = { op };
      item.seq = await idb('queue', 'readwrite', (s) => s.add(item));
      queue.push(item);
    }
    rerender('local');
    pump();
  }
  function uploadsOf(op) {
    return (op.photos || []).map((p) => p.upload).filter(Boolean);
  }
  function prepareOp(op) {
    const o = clone(op);
    if (o.post) o.post = canon(o.post);
    if (o.photo) o.photo = mapPhoto(o.photo);
    if (o.order) o.order = o.order.map(mapPhoto);
    return o;
  }
  async function ensureUploaded(id) {
    const r = await api('GET', '/api/uploads/' + id);
    if (r.status === 200 && r.data.exists) return;
    const rec = await idb('blobs', 'readonly', (s) => s.get(id));
    if (!rec) throw new Error('This photo is no longer on the phone');
    const up = await api('PUT', '/api/uploads/' + id, rec.blob, { filename: rec.name, timeout: 0 });
    if (up.status !== 200) throw new Error(up.data.error || 'upload failed');
  }
  function onAck(item, result) {
    const op = item.op, post = result.post;
    if (op.type === 'create_post' && op.ref) { refs[op.ref] = result.slug; kvSet('refs', refs); }
    const before = op.post ? canon(op.post) : null;
    if (before && !before.startsWith('ref:') && before !== result.slug) { aliases[before] = result.slug; kvSet('aliases', aliases); }
    // remember which server photo each phone photo became, and keep showing the phone's copy
    const added = op.type === 'create_post' ? post.photos.slice(0, op.photos.length)
      : op.type === 'add_photos' ? post.photos.slice(-op.photos.length) : [];
    if (added.length) {
      uploadsOf(op).forEach((up, i) => {
        if (!added[i]) return;
        photomap['local:' + up] = added[i].web;
        if (blobUrls.has(up)) blobUrls.set(added[i].web, blobUrls.get(up));
        idb('blobs', 'readwrite', (s) => s.delete(up));
      });
      kvSet('photomap', photomap);
    }
    if (post) {
      if (before && before !== post.slug) { full.delete(before); serverPosts = serverPosts.filter((s) => s.slug !== before); }
      full.set(post.slug, post);
      kvSet('post:' + post.slug, post);
      upsertSummary(post);
    }
  }
  async function pump() {
    if (pumping || needLogin) return;
    pumping = true;
    clearTimeout(retryTimer);
    renderChip();
    try {
      while (queue.length) {
        const item = queue[0];
        inflight = item.seq;
        let res;
        try {
          for (const up of uploadsOf(item.op)) await ensureUploaded(up);
          res = await api('POST', '/api/ops', prepareOp(item.op));
        } catch (e) {
          if (e instanceof NetError) throw e;
          res = { status: 422, data: { error: e.message } };
        }
        if (res.status === 200) onAck(item, res.data);
        else {
          failed.push({ op: item.op, error: res.data.error || `refused (${res.status})` });
          toast(`A change couldn't be saved: ${res.data.error || res.status}`);
        }
        await idb('queue', 'readwrite', (s) => s.delete(item.seq));
        queue.shift();
        inflight = null;
        rerender('ack');
      }
      retryDelay = 0;
      loadStatus();
    } catch (e) {
      retryDelay = Math.min(30000, retryDelay ? retryDelay * 2 : 1000);
      retryTimer = setTimeout(pump, retryDelay);
    } finally {
      inflight = null;
      pumping = false;
      renderChip();
    }
  }

  // ---------- images ----------
  const BLANK = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
  const loadingBlobs = new Set();
  function imgSrc(web, w) {
    if (blobUrls.has(web)) return blobUrls.get(web);
    if (web.startsWith('local:')) {
      const id = web.slice(6);
      if (photomap[web]) return imgSrc(photomap[web], w);
      if (blobUrls.has(id)) return blobUrls.get(id);
      if (!loadingBlobs.has(id)) {
        loadingBlobs.add(id);
        idb('blobs', 'readonly', (s) => s.get(id)).then((rec) => {
          if (!rec || blobUrls.has(id)) return;
          const url = URL.createObjectURL(rec.blob);
          blobUrls.set(id, url);
          document.querySelectorAll(`img[data-local="${id}"]`).forEach((im) => { im.src = url; });
        }).catch(() => {});
      }
      return BLANK;
    }
    return `/media/${web.split('/').map(encodeURIComponent).join('/')}?w=${w}`;
  }
  function photoImg(web, w, attrs) {
    const local = web.startsWith('local:') && !photomap[web] ? web.slice(6) : null;
    return h('img', { ...attrs, src: imgSrc(web, w), 'data-local': local });
  }
  async function storePhotos(files) {
    const out = [];
    for (const f of files) {
      const id = uid();
      await idb('blobs', 'readwrite', (s) => s.put({ blob: f, name: f.name || 'photo.jpg', type: f.type }, id));
      blobUrls.set(id, URL.createObjectURL(f));
      out.push(id);
    }
    return out;
  }

  // read the date a photo was taken from its EXIF, if it has one
  async function photoDate(file) {
    try {
      const buf = new DataView(await file.slice(0, 256 * 1024).arrayBuffer());
      if (buf.getUint16(0) !== 0xffd8) throw 0;
      let o = 2;
      while (o < buf.byteLength - 4) {
        const marker = buf.getUint16(o), len = buf.getUint16(o + 2);
        if (marker === 0xffe1 && buf.getUint32(o + 4) === 0x45786966) {
          const t = o + 10, le = buf.getUint16(t) === 0x4949;
          const u16 = (p) => buf.getUint16(p, le), u32 = (p) => buf.getUint32(p, le);
          const readTag = (ifd, want) => {
            const n = u16(t + ifd);
            for (let i = 0; i < n; i++) {
              const e = t + ifd + 2 + i * 12;
              if (u16(e) === want) return u32(e + 8);
            }
            return null;
          };
          const ifd0 = u32(t + 4);
          const exifIfd = readTag(ifd0, 0x8769);
          let ptr = exifIfd !== null ? readTag(exifIfd, 0x9003) : null;
          if (ptr === null) ptr = readTag(ifd0, 0x9003);
          if (ptr === null) ptr = readTag(ifd0, 0x0132);
          if (ptr === null) break;
          let s = '';
          for (let i = 0; i < 10; i++) s += String.fromCharCode(buf.getUint8(t + ptr + i));
          if (/^\d{4}:\d{2}:\d{2}$/.test(s)) return s.replace(/:/g, '-');
          break;
        }
        o += 2 + len;
      }
    } catch (e) { /* no EXIF */ }
    return file.lastModified ? localDate(new Date(file.lastModified)) : null;
  }

  // ---------- views ----------
  const view = () => $('#view');
  let current = { name: '', key: null };
  let gridFilter = '';
  let gridLimit = 90;

  function route() {
    const hash = location.hash.replace(/^#/, '') || '/';
    const [path, qs] = hash.split('?');
    const parts = path.split('/').filter(Boolean);
    closeSheet();
    document.body.classList.toggle('hide-fab', parts[0] === 'new' || parts[0] === 'post');
    if (parts[0] === 'new') { current = { name: 'new', shared: /shared=1/.test(qs || '') }; renderNew(); }
    else if (parts[0] === 'post' && parts[1]) {
      const key = decodeURIComponent(parts.slice(1).join('/'));
      current = { name: 'post', key };
      renderPost(true);
      loadPost(canon(key));
    } else if (parts[0] === 'trash') { current = { name: 'trash' }; renderGrid(true); }
    else { current = { name: 'grid' }; renderGrid(true); }
    window.scrollTo(0, 0);
  }

  let rerenderQueued = false;
  function rerender() {
    if (rerenderQueued) return;
    rerenderQueued = true;
    requestAnimationFrame(() => {
      rerenderQueued = false;
      renderChip();
      if (current.name === 'grid' || current.name === 'trash') renderGrid(false);
      else if (current.name === 'post') renderPost(false);
    });
  }

  function renderGrid(fresh) {
    const trash = current.name === 'trash';
    if (fresh || !$('.grid', view())) {
      view().replaceChildren(
        trash ? h('div', { class: 'page' }, h('a', { class: 'back', href: '#/' }, '‹ All posts'), h('h1', {}, 'Deleted posts'))
          : h('div', { class: 'search' }, h('input', { type: 'search', placeholder: 'Search titles and tags', value: gridFilter,
            oninput: (e) => { gridFilter = e.target.value; gridLimit = 90; renderGrid(false); } })),
        h('div', { class: 'grid' }), h('div', { class: 'grid-foot' }));
    }
    const q = gridFilter.trim().toLowerCase();
    const all = displayList().filter((s) => (trash ? s.deleted : !s.deleted) &&
      (trash || !q || (s.title || '').toLowerCase().includes(q) || (s.tags || []).join(' ').toLowerCase().includes(q)));
    const shown = all.slice(0, gridLimit);
    const grid = $('.grid', view());
    const sig = shown.map((s) => [s.slug, s.thumbnail, s.count, s.pending ? 1 : 0, s.title].join('|')).join('\n');
    if (grid.dataset.sig !== sig) {
      grid.dataset.sig = sig;
      grid.replaceChildren(...shown.map((s) => h('a', { class: 'tile' + (s.deleted ? ' deleted' : ''), href: '#/post/' + encodeURIComponent(s.slug), title: s.title },
        s.thumbnail ? photoImg(s.thumbnail, 240, { alt: s.title, loading: 'lazy' }) : null,
        s.pending ? h('span', { class: 'badge sending' }, 'saving') : s.count > 1 ? h('span', { class: 'badge' }, s.count) : null)));
    }
    const foot = $('.grid-foot', view());
    foot.replaceChildren(
      !all.length ? h('div', { class: 'empty' }, trash ? 'Nothing deleted.' : serverPosts.length ? 'No posts match.' : 'Loading posts…') : '',
      all.length > shown.length ? h('button', { class: 'btn more', onclick: () => { gridLimit += 150; renderGrid(false); } }, `Show more (${all.length - shown.length})`) : '');
  }

  // ----- new post -----
  let draft = null;
  function newDraft() { return { files: [], title: '', date: today(), caption: '', tags: 'photoblog', photoDate: null, urls: [] }; }
  async function renderNew() {
    if (!draft) draft = newDraft();
    if (current.shared) {
      current.shared = false;
      const shared = await kvGet('shared');
      if (shared && shared.length) {
        await kvSet('shared', []);
        addDraftFiles(shared.map((s) => new File([s.blob], s.name || 'photo.jpg', { type: s.type || s.blob.type })));
      }
    }
    const d = draft;
    const fileInput = () => h('input', { type: 'file', accept: 'image/*', multiple: true,
      onchange: (e) => { addDraftFiles(Array.from(e.target.files)); e.target.value = ''; } });
    const strip = h('div', { class: 'strip' },
      d.files.map((f, i) => h('div', { class: 'thumb' }, h('img', { src: d.urls[i], alt: '' }),
        h('div', { class: 'tools' },
          h('button', { type: 'button', 'aria-label': 'Move left', onclick: () => moveDraft(i, -1), disabled: i === 0 }, '‹'),
          h('button', { type: 'button', 'aria-label': 'Remove', onclick: () => { d.files.splice(i, 1); d.urls.splice(i, 1); renderNew(); } }, '✕'),
          h('button', { type: 'button', 'aria-label': 'Move right', onclick: () => moveDraft(i, 1), disabled: i === d.files.length - 1 }, '›')))),
      d.files.length ? h('label', { class: 'add', 'aria-label': 'Add more photos' }, '+', fileInput()) : null);
    const useDate = d.photoDate && d.photoDate !== d.date
      ? h('button', { type: 'button', class: 'linkish', onclick: () => { d.date = d.photoDate; renderNew(); } }, `Use the photo date (${niceDate(d.photoDate)})`) : null;
    view().replaceChildren(h('div', { class: 'page' },
      h('a', { class: 'back', href: '#/' }, '‹ Cancel'),
      h('h1', {}, 'New post'),
      d.files.length ? strip : h('label', { class: 'picker' }, h('div', {}, h('div', { style: 'font-size:34px' }, '＋'), 'Choose photos'), fileInput()),
      h('label', { class: 'field' }, h('span', {}, 'Title'),
        h('input', { id: 'new-title', value: d.title, placeholder: d.date, oninput: (e) => { d.title = e.target.value; } })),
      h('div', { class: 'row' },
        h('label', { class: 'field' }, h('span', {}, 'Date'),
          h('input', { id: 'new-date', type: 'date', value: d.date, onchange: (e) => { d.date = e.target.value || today(); renderNew(); } }))),
      useDate,
      h('label', { class: 'field' }, h('span', {}, 'Caption'),
        h('textarea', { id: 'new-caption', rows: 2, value: d.caption, oninput: (e) => { d.caption = e.target.value; autogrow(e.target); } })),
      h('label', { class: 'field' }, h('span', {}, 'Tags, separated by commas'),
        h('input', { id: 'new-tags', value: d.tags, oninput: (e) => { d.tags = e.target.value; } })),
      h('button', { class: 'btn primary wide', id: 'post-btn', type: 'button', disabled: !d.files.length, onclick: submitNew }, 'Post')));
    view().querySelectorAll('textarea').forEach(autogrow);
  }
  async function addDraftFiles(files) {
    const d = draft || (draft = newDraft());
    const imgs = files.filter((f) => !f.type || f.type.startsWith('image/'));
    for (const f of imgs) { d.files.push(f); d.urls.push(URL.createObjectURL(f)); }
    if (!d.photoDate && imgs[0]) {
      const pd = await photoDate(imgs[0]);
      if (pd) d.photoDate = pd;
    }
    if (current.name === 'new') renderNew();
  }
  function moveDraft(i, dir) {
    const d = draft, j = i + dir;
    [d.files[i], d.files[j]] = [d.files[j], d.files[i]];
    [d.urls[i], d.urls[j]] = [d.urls[j], d.urls[i]];
    renderNew();
  }
  async function submitNew() {
    const d = draft;
    if (!d.files.length) return;
    $('#post-btn').disabled = true;
    const ids = await storePhotos(d.files);
    const ref = uid();
    const tags = d.tags.split(',').map((t) => t.trim()).filter(Boolean);
    await enqueue({ type: 'create_post', ref, title: d.title.trim(), date: d.date, caption: d.caption,
      tags: tags.length ? tags : ['photoblog'], photos: ids.map((id) => ({ upload: id, caption: '' })) });
    d.urls.forEach((u) => URL.revokeObjectURL(u));
    draft = null;
    location.hash = '#/post/' + encodeURIComponent('ref:' + ref);
    toast('Posted. It goes on the blog about a minute after your last edit.');
  }

  // ----- edit a post -----
  const saveTimers = {};   // key -> timer, while typing
  const pendingSaves = {}; // key -> function that saves now
  function debounceSave(tk, go, now) {
    clearTimeout(saveTimers[tk]);
    const run = () => { delete saveTimers[tk]; delete pendingSaves[tk]; go(); };
    if (now) run(); else { pendingSaves[tk] = run; saveTimers[tk] = setTimeout(run, 600); }
  }
  function flushSaves() { Object.values(pendingSaves).forEach((run) => run()); }
  function saveField(key, field, value, now) {
    debounceSave(key + ':' + field, () => enqueue({ type: 'update_post', post: key, [field]: value }), now);
  }
  function savePhotoCaption(key, web, value, now) {
    debounceSave(key + ':' + web, () => enqueue({ type: 'update_photo', post: key, photo: web, caption: value }), now);
  }
  function previewUrl(p) {
    const m = /^(\d{8})_(.+)$/.exec(p.slug || '');
    return m ? `/photoblog/${m[1]}-${m[2].replace(/_/g, '-')}/` : null;
  }

  function renderPost(fresh) {
    const key = current.key;
    const c = canon(key);
    if (c !== key && !c.startsWith('ref:')) {
      current.key = c;
      history.replaceState(null, '', '#/post/' + encodeURIComponent(c));
    }
    const p = displayPost(current.key);
    if (!p) {
      if (fresh || !$('.post-page', view())) {
        const s = serverPosts.find((x) => x.slug === c);
        view().replaceChildren(h('div', { class: 'page post-page' }, h('a', { class: 'back', href: '#/' }, '‹ All posts'),
          h('p', { class: 'empty' }, s ? 'Loading…' : (offline ? 'This post isn’t saved on the phone yet. It will load once you’re back online.' : 'Loading…'))));
      }
      return;
    }
    const k = current.key;
    const page = $('.post-page', view());
    const structure = JSON.stringify([p.slug, p.deleted, p.photos.map((x) => [x.web, x.deleted])]);
    if (!fresh && page && page.dataset.key === k && page.dataset.structure === structure) {
      // only refresh text that isn't being edited
      const set = (id, v) => { const el = document.getElementById(id); if (el && document.activeElement !== el && !saveTimers[k + ':' + id.slice(2)] && el.value !== v) { el.value = v; if (el.tagName === 'TEXTAREA') autogrow(el); } };
      set('f-title', p.title || ''); set('f-date', p.date || ''); set('f-caption', p.caption || ''); set('f-tags', (p.tags || []).join(', '));
      page.querySelectorAll('textarea[data-web]').forEach((t) => {
        const ph = p.photos.find((x) => x.web === t.dataset.web);
        if (ph && document.activeElement !== t && !saveTimers[k + ':' + t.dataset.web] && t.value !== (ph.caption || '')) { t.value = ph.caption || ''; autogrow(t); }
      });
      const st = $('.save-state', page);
      if (st) st.textContent = p.pending ? 'Saving…' : 'Saved';
      return;
    }
    const scroll = window.scrollY;
    const visible = p.photos.filter((x) => !x.deleted);
    const order = visible.map((x) => x.web);
    const move = (i, j) => { const o = order.slice(); const [x] = o.splice(i, 1); o.splice(j, 0, x); enqueue({ type: 'reorder_photos', post: k, order: o }); };
    const prev = previewUrl(p);
    const addInput = h('input', { type: 'file', accept: 'image/*', multiple: true, style: 'display:none',
      onchange: async (e) => {
        const files = Array.from(e.target.files); e.target.value = '';
        if (!files.length) return;
        const ids = await storePhotos(files);
        enqueue({ type: 'add_photos', post: k, photos: ids.map((id) => ({ upload: id, caption: '' })) });
      } });
    const el = h('div', { class: 'page post-page', 'data-key': k, 'data-structure': structure },
      h('a', { class: 'back', href: p.deleted ? '#/trash' : '#/' }, '‹ All posts'),
      p.deleted ? h('div', { class: 'banner' }, 'This post is deleted.',
        h('button', { class: 'btn', type: 'button', onclick: () => enqueue({ type: 'restore_post', post: k }) }, 'Restore')) : null,
      h('label', { class: 'field' }, h('span', {}, 'Title'),
        h('input', { id: 'f-title', value: p.title || '', oninput: (e) => saveField(k, 'title', e.target.value), onchange: (e) => saveField(k, 'title', e.target.value, true) })),
      h('div', { class: 'row' },
        h('label', { class: 'field' }, h('span', {}, 'Date'),
          h('input', { id: 'f-date', type: 'date', value: p.date || '', onchange: (e) => e.target.value && saveField(k, 'date', e.target.value, true) }))),
      h('label', { class: 'field' }, h('span', {}, 'Caption'),
        h('textarea', { id: 'f-caption', rows: 2, value: p.caption || '', oninput: (e) => { autogrow(e.target); saveField(k, 'caption', e.target.value); }, onchange: (e) => saveField(k, 'caption', e.target.value, true) })),
      h('label', { class: 'field' }, h('span', {}, 'Tags, separated by commas'),
        h('input', { id: 'f-tags', value: (p.tags || []).join(', '),
          oninput: (e) => saveField(k, 'tags', e.target.value.split(',').map((t) => t.trim()).filter(Boolean)),
          onchange: (e) => saveField(k, 'tags', e.target.value.split(',').map((t) => t.trim()).filter(Boolean), true) })),
      h('div', { class: 'links' },
        h('span', { class: 'save-state hint' }, p.pending ? 'Saving…' : 'Saved'),
        prev && !p.local ? h('a', { href: prev, target: '_blank', rel: 'noopener' }, 'Preview this post') : null),
      visible.map((ph, i) => h('div', { class: 'photo' },
        photoImg(ph.web, 960, { alt: ph.alt || '', loading: i > 2 ? 'lazy' : null }),
        h('div', { class: 'body' },
          ph.local ? h('div', { class: 'sending' }, 'Sending to the server…') : null,
          h('textarea', { class: 'cap', rows: 1, placeholder: 'Photo caption', 'data-web': ph.web, value: ph.caption || '',
            oninput: (e) => { autogrow(e.target); savePhotoCaption(k, ph.web, e.target.value); },
            onchange: (e) => savePhotoCaption(k, ph.web, e.target.value, true) }),
          h('div', { class: 'tools' },
            visible.length > 1 && i > 0 ? h('button', { type: 'button', onclick: () => move(i, i - 1) }, '↑ Up') : null,
            visible.length > 1 && i < visible.length - 1 ? h('button', { type: 'button', onclick: () => move(i, i + 1) }, '↓ Down') : null,
            visible.length > 1 && i > 0 ? h('button', { type: 'button', onclick: () => move(i, 0) }, 'Make first') : null,
            h('button', { type: 'button', class: 'del', onclick: () => {
              enqueue({ type: 'delete_photo', post: k, photo: ph.web });
              toast('Photo removed.', 'Undo', () => enqueue({ type: 'restore_photo', post: k, photo: ph.web }));
            } }, 'Remove'))))),
      h('button', { class: 'btn wide', type: 'button', onclick: () => addInput.click() }, '+ Add photos'), addInput,
      !p.deleted ? h('button', { class: 'btn danger wide', type: 'button', onclick: () => {
        enqueue({ type: 'delete_post', post: k });
        toast('Post deleted.', 'Undo', () => enqueue({ type: 'restore_post', post: k }));
        location.hash = '#/';
      } }, 'Delete post') : null);
    view().replaceChildren(el);
    el.querySelectorAll('textarea').forEach(autogrow);
    if (!fresh) window.scrollTo(0, scroll);
  }

  // ---------- status chip and sheets ----------
  function statusLine() {
    const n = queue.length;
    const s = serverStatus;
    if (needLogin) return ['Passcode needed', 'warn'];
    if (n && offline) return [`Offline · ${n} waiting`, 'warn'];
    if (n) return [`Saving ${n}…`, 'busy'];
    if (failed.length) return [`${failed.length} not saved`, 'warn'];
    if (offline) return ['Offline', 'warn'];
    if (!s) return ['…', ''];
    if (s.error) return ['Publish problem', 'warn'];
    if (s.publishing) return ['Publishing…', 'busy'];
    if (s.pending && s.pending.length && s.publish_at) {
      const left = Math.max(0, Math.round(s.publish_at - s.server_time - (Date.now() / 1000 - statusAt)));
      return [left > 0 ? `Saved · publishing in ${left}s` : 'Publishing…', 'busy'];
    }
    if (s.last && s.last.at) return [`Published ${ago(s.last.at)}`, 'ok'];
    return ['Saved', 'ok'];
  }
  function renderChip() {
    const [text, cls] = statusLine();
    const chip = $('#status-chip');
    chip.textContent = text;
    chip.className = 'chip ' + cls;
  }
  let sheetKind = null;
  function closeSheet() { sheetKind = null; $('#sheet-root').replaceChildren(); }
  function openSheet(kind) { sheetKind = kind; renderSheet(); }
  function renderSheetIfOpen() { if (sheetKind === 'status') renderSheet(); }
  function renderSheet() {
    const s = serverStatus || {};
    let body;
    if (sheetKind === 'status') {
      const pendingServer = (s.pending || []);
      body = [
        h('h2', {}, statusLine()[0]),
        queue.length ? h('p', {}, `${queue.length} change${queue.length > 1 ? 's' : ''} on this phone ${offline ? 'will be sent when the server is reachable' : 'being sent now'}.`) : null,
        pendingServer.length ? [h('p', {}, 'Saved on the server, going to GitHub next:'), h('ul', {}, pendingServer.slice(-8).map((d) => h('li', {}, d)))] : null,
        s.last && s.last.at ? h('p', {}, `Last published ${ago(s.last.at)}: ${(s.last.message || '').split('\n')[0]}${s.last.pushed === false ? ' (committed, not pushed yet)' : ''}`) : null,
        s.push === false ? h('p', {}, 'Pushing to GitHub is off on this server, so changes are only committed there.') : null,
        s.error ? h('p', { style: 'color:var(--warn)' }, s.error) : null,
        failed.length ? [h('p', { style: 'color:var(--warn)' }, 'Not saved:'), h('ul', {}, failed.map((f) => h('li', {}, `${f.op.type.replace(/_/g, ' ')}: ${f.error}`))),
          h('button', { class: 'btn', type: 'button', onclick: () => { failed = []; renderChip(); renderSheet(); } }, 'Dismiss')] : null,
        h('button', { class: 'btn primary wide', type: 'button', disabled: !(pendingServer.length) || offline,
          onclick: async () => { try { const r = await api('POST', '/api/publish'); serverStatus = r.data; statusAt = Date.now() / 1000; } catch (e) { /* offline */ } renderChip(); renderSheet(); setTimeout(loadStatus, 1500); } }, 'Publish now'),
        h('a', { class: 'btn wide', href: '/photoblog/', target: '_blank', rel: 'noopener' }, 'Open the preview'),
      ];
    } else {
      body = [h('div', { class: 'menu' },
        h('button', { type: 'button', onclick: () => openSheet('status') }, 'Publishing status'),
        h('a', { href: '/photoblog/', target: '_blank', rel: 'noopener' }, 'Preview of the blog'),
        s.site_url ? h('a', { href: s.site_url, target: '_blank', rel: 'noopener' }, 'Live blog') : null,
        h('a', { href: '#/trash', onclick: closeSheet }, 'Deleted posts'),
        h('button', { type: 'button', onclick: () => { closeSheet(); loadPosts(); loadStatus(); toast('Refreshed.'); } }, 'Refresh from the server'))];
    }
    $('#sheet-root').replaceChildren(h('div', { class: 'sheet-backdrop', onclick: closeSheet }), h('div', { class: 'sheet', role: 'dialog' }, body));
  }

  function toast(msg, actionLabel, action) {
    const t = h('div', { class: 'toast' }, h('span', {}, msg),
      actionLabel ? h('button', { type: 'button', onclick: () => { t.remove(); action(); } }, actionLabel) : null);
    $('#toasts').append(t);
    setTimeout(() => t.remove(), actionLabel ? 6000 : 3500);
  }

  function showLogin() {
    if ($('#login-sheet')) return;
    sheetKind = 'login';
    let input;
    $('#sheet-root').replaceChildren(h('div', { class: 'sheet-backdrop' }), h('div', { class: 'sheet', id: 'login-sheet' },
      h('h2', {}, 'Enter the app passcode'),
      h('p', {}, 'It’s the passcode set on the server. You only need to enter it once on this phone.'),
      input = h('input', { type: 'password', autocomplete: 'current-password', style: 'width:100%;padding:10px;border-radius:10px;border:1px solid var(--line)' }),
      h('button', { class: 'btn primary wide', type: 'button', onclick: async () => {
        const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ passcode: input.value }) });
        if (r.ok) { needLogin = false; closeSheet(); loadPosts(); loadStatus(); pump(); } else toast('That passcode didn’t work.');
      } }, 'Continue')));
  }

  // ---------- start ----------
  async function start() {
    $('#status-chip').addEventListener('click', () => openSheet('status'));
    $('#menu-btn').addEventListener('click', () => openSheet('menu'));
    window.addEventListener('hashchange', route);
    window.addEventListener('online', () => { setOffline(false); pump(); loadStatus(); });
    window.addEventListener('offline', () => setOffline(true));
    // save half-typed text straight away when the app goes to the background
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) flushSaves(); else { pump(); loadStatus(); loadPosts(); }
    });
    window.addEventListener('pagehide', flushSaves);
    window.addEventListener('hashchange', flushSaves);

    try {
      queue = (await idb('queue', 'readonly', (s) => s.getAll())) || [];
      refs = (await kvGet('refs')) || {};
      aliases = (await kvGet('aliases')) || {};
      photomap = (await kvGet('photomap')) || {};
      serverPosts = (await kvGet('posts')) || [];
    } catch (e) { console.warn('local storage unavailable', e); }
    // the last copies of posts that have changes waiting, so they show right while offline
    const keys = new Set(queue.map((it) => it.op.post).filter(Boolean).map(canon));
    for (const k of keys) {
      const cached = await kvGet('post:' + k).catch(() => null);
      if (cached) full.set(cached.slug, cached);
    }
    route();
    if (current.name === 'post' && !full.has(canon(current.key))) {
      const cached = await kvGet('post:' + canon(current.key)).catch(() => null);
      if (cached) { full.set(cached.slug, cached); rerender(); }
    }
    try {
      const r = await api('GET', '/api/session');
      if (r.data.auth_required && !r.data.ok) { needLogin = true; showLogin(); }
    } catch (e) { /* offline */ }
    loadPosts();
    loadStatus();
    pump();
    setInterval(() => { if (!document.hidden) { loadStatus(); } }, 3000);
    setInterval(renderChip, 1000);
    setInterval(() => { if (!document.hidden) loadPosts(); }, 60000);
    if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  // exposed for tests
  window.__photoblog = { get queue() { return queue; }, get offline() { return offline; }, get refs() { return refs; },
    get status() { return serverStatus; }, pump, loadStatus };
  start();
})();

/* On-phone mode: the app does the server's job itself.
 *
 * Posts are read from the blog's repository on GitHub and kept on the phone.
 * Changes wait in the phone's queue (shown at once, like always), and a while
 * after the last edit they're applied to the latest version of each post and
 * pushed to GitHub as one commit, written exactly as the Python server and
 * scripts/process_photos.py would write them.
 */
(function () {
  'use strict';

  const CFG_KEY = 'pb_github';
  const DEFAULTS = { owner: 'k1monfared', repo: 'photoblog', branch: 'main', token: '', idle: 60,
    api: 'https://api.github.com', raw: 'https://raw.githubusercontent.com',
    site: 'https://k1monfared.github.io/photoblog/' };
  const MAX_W = 1200, MAX_H = 1600, QUALITY = 0.85;
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  class OpError extends Error {}
  class HttpError extends Error { constructor(msg, status) { super(msg); this.status = status; } }

  function config() {
    let c = {};
    try { c = JSON.parse(localStorage.getItem(CFG_KEY) || '{}'); } catch (e) { /* ignore */ }
    return { ...DEFAULTS, ...c };
  }
  function saveConfig(c) { localStorage.setItem(CFG_KEY, JSON.stringify({ ...config(), ...c })); }

  // ---------- local cache of the repository (IndexedDB 'kv' store, shared with app.js) ----------
  let idbp = null;
  function kv(mode, fn) {
    if (!idbp) {
      idbp = new Promise((resolve, reject) => {
        const r = indexedDB.open('photoblog-app', 1);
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
    return idbp.then((d) => new Promise((resolve, reject) => {
      const t = d.transaction('kv', mode);
      const req = fn(t.objectStore('kv'));
      t.oncomplete = () => resolve(req && req.result);
      t.onerror = () => reject(t.error);
    }));
  }
  const kvGet = (k) => kv('readonly', (s) => s.get(k));
  const kvSet = (k, v) => kv('readwrite', (s) => s.put(v, k));

  // state = { commit, tree, posts: {slug: {sha, data}}, files: [paths under files/photoblog and posts] }
  let state = null;
  async function loadState() {
    if (!state) state = (await kvGet('gh_state')) || null;
    return state;
  }

  // ---------- GitHub API ----------
  async function gh(method, path, body) {
    const c = config();
    let res;
    try {
      res = await fetch(c.api + path, {
        method,
        headers: { Authorization: `Bearer ${c.token}`, Accept: 'application/vnd.github+json',
          ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        cache: 'no-store',
      });
    } catch (e) { throw new HttpError('no connection to GitHub', 0); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new HttpError(data.message || `GitHub said ${res.status}`, res.status);
    return data;
  }
  const repoPath = () => { const c = config(); return `/repos/${c.owner}/${c.repo}`; };

  async function checkAccess() {
    const r = await gh('GET', repoPath());
    if (!r.permissions || !r.permissions.push) throw new HttpError('This token can read the repository but not write to it', 403);
    return r;
  }

  async function head() {
    const ref = await gh('GET', `${repoPath()}/git/ref/heads/${encodeURIComponent(config().branch)}`);
    const commit = await gh('GET', `${repoPath()}/git/commits/${ref.object.sha}`);
    return { commit: ref.object.sha, tree: commit.tree.sha };
  }

  function b64ToText(b64) {
    const bin = atob(b64.replace(/\s/g, ''));
    const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  }
  async function blobToB64(blob) {
    const buf = new Uint8Array(await blob.arrayBuffer());
    let s = '';
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return btoa(s);
  }

  async function pool(items, n, fn) {
    let i = 0;
    const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) { const k = i++; await fn(items[k], k); }
    });
    await Promise.all(workers);
  }

  /* Bring the phone's copy up to date with the branch on GitHub. Only posts whose
   * file changed are downloaded again. */
  let syncing = null;
  function sync(onProgress) {
    if (!syncing) syncing = doSync(onProgress).finally(() => { syncing = null; });
    return syncing;
  }
  async function doSync(onProgress) {
    await loadState();
    const h = await head();
    if (state && state.commit === h.commit) return { state, changed: false };
    const tree = await gh('GET', `${repoPath()}/git/trees/${h.tree}?recursive=1`);
    if (tree.truncated) throw new HttpError('The repository is too big to list in one go', 0);
    const old = (state && state.posts) || {};
    const posts = {};
    const want = [];
    const files = [];
    for (const e of tree.tree) {
      if (e.type !== 'blob') continue;
      if (e.path.startsWith('files/photoblog/') || e.path.startsWith('posts/')) files.push(e.path);
      const m = /^metadata\/([^/]+)\.json$/.exec(e.path);
      if (!m) continue;
      if (old[m[1]] && old[m[1]].sha === e.sha) posts[m[1]] = old[m[1]];
      else want.push({ slug: m[1], sha: e.sha });
    }
    let done = 0;
    await pool(want, 8, async (w) => {
      const b = await gh('GET', `${repoPath()}/git/blobs/${w.sha}`);
      try {
        const data = JSON.parse(b64ToText(b.content));
        data.slug = w.slug;
        posts[w.slug] = { sha: w.sha, data };
      } catch (e) { /* not valid JSON: skip it like the server does */ }
      done++;
      if (onProgress && (done % 20 === 0 || done === want.length)) onProgress(done, want.length);
    });
    state = { commit: h.commit, tree: h.tree, posts, files };
    await kvSet('gh_state', state);
    return { state, changed: true };
  }

  // ---------- the blog's own rules, as in pbserver/store.py ----------
  function slugName(title) {
    let s = title.toLowerCase().replace(/[^\w\s]/g, '').replace(/\s+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
    return s || 'photo';
  }
  function checkDate(d) {
    if (typeof d !== 'string' || !DATE_RE.test(d)) throw new OpError(`date must look like 2026-12-29, got ${d}`);
    return d;
  }
  function cleanTags(tags) {
    if (typeof tags === 'string') tags = tags.split(',');
    tags = (tags || []).map((t) => String(t).trim()).filter(Boolean);
    return tags.length ? tags : ['photoblog'];
  }
  const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  function numberAlts(data, oldTitle) {
    const title = data.title || data.date;
    const names = [title, oldTitle, data.date].filter(Boolean);
    const auto = new RegExp(`^(?:${names.map(reEsc).join('|')})(?: - \\d+)?$`);
    const visible = data.photos.filter((p) => !p.deleted);
    visible.forEach((p, i) => {
      if (!p.alt || auto.test(p.alt)) p.alt = visible.length > 1 ? `${title} - ${i + 1}` : title;
    });
  }

  // exactly scripts/process_photos.py generate_markdown_from_json
  function markdown(data) {
    if (data.deleted) return null;
    const title = 'title' in data ? data.title : (data.date || 'Untitled');
    const tags = (data.tags || ['photoblog']).join(', ');
    const photos = (data.photos || []).filter((p) => !p.deleted);
    if (!photos.length) return null;
    const lines = ['---', `tags: ${tags}`, `thumbnail: ${photos[0].web || ''}`, '---', '', `# ${title}`, ''];
    if (data.caption) { lines.push(data.caption); lines.push(''); }
    for (const p of photos) {
      const alt = 'alt' in p ? p.alt : title;
      lines.push(`![${alt}](${p.web || ''})`);
      lines.push('');
      const cap = p.caption || '';
      if (cap) {
        lines.push(!cap.includes('\n') && [...cap].length < 120 ? `*${cap}*` : cap);
        lines.push('');
      }
      const ex = p.exif || {};
      if (Object.keys(ex).length) {
        const parts = [];
        if ('camera' in ex) parts.push(`**Camera:** ${ex.camera}`);
        if ('lens' in ex) parts.push(`**Lens:** ${ex.lens}`);
        const st = [];
        if ('focal_length' in ex) st.push(ex.focal_length);
        if ('aperture' in ex) st.push(ex.aperture);
        if ('shutter_speed' in ex) st.push(ex.shutter_speed);
        if ('iso' in ex) st.push(`ISO ${ex.iso}`);
        if (st.length) parts.push(`**Settings:** ${st.join(' | ')}`);
        if (parts.length) { lines.push(parts.join('  \n')); lines.push(''); }
      }
    }
    return lines.join('\n') + '\n';
  }

  // the JSON file, keys in the order the other editors write them
  function jsonText(data) {
    const body = { ...data };
    const visible = (body.photos || []).filter((p) => !p.deleted);
    if (visible.length) body.thumbnail = visible[0].web;
    const order = ['title', 'date', 'slug', 'caption', 'tags', 'photos', 'thumbnail', 'deleted'];
    const out = {};
    for (const k of order) if (k in body) out[k] = body[k];
    for (const k of Object.keys(body)) if (!(k in out)) out[k] = body[k];
    return JSON.stringify(out, null, 2) + '\n';
  }

  // ---------- photos: web copy and EXIF, as resize_image and read_exif do ----------
  function readExif(buf) {
    const out = {};
    const v = new DataView(buf);
    if (v.byteLength < 4 || v.getUint16(0) !== 0xffd8) return out;
    let o = 2;
    while (o < v.byteLength - 4) {
      const marker = v.getUint16(o), len = v.getUint16(o + 2);
      if (marker === 0xffe1 && v.getUint32(o + 4) === 0x45786966) {
        const t = o + 10, le = v.getUint16(t) === 0x4949;
        const u16 = (p) => v.getUint16(p, le), u32 = (p) => v.getUint32(p, le);
        const entries = (ifd) => {
          const m = new Map();
          if (t + ifd + 2 > v.byteLength) return m;
          const n = u16(t + ifd);
          for (let i = 0; i < n; i++) {
            const e = t + ifd + 2 + i * 12;
            if (e + 12 > v.byteLength) break;
            m.set(u16(e), { type: u16(e + 2), count: u32(e + 4), at: e + 8 });
          }
          return m;
        };
        const val = (en) => {
          if (!en) return undefined;
          const sizes = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };
          const size = (sizes[en.type] || 1) * en.count;
          const p = size > 4 ? t + u32(en.at) : en.at;
          if (en.type === 2) {
            let s = '';
            for (let i = 0; i < en.count && p + i < v.byteLength; i++) { const ch = v.getUint8(p + i); if (!ch) break; s += String.fromCharCode(ch); }
            return s;
          }
          if (en.type === 3) return u16(p);
          if (en.type === 4) return u32(p);
          if (en.type === 5 || en.type === 10) {
            const num = en.type === 5 ? u32(p) : v.getInt32(p, le), den = en.type === 5 ? u32(p + 4) : v.getInt32(p + 4, le);
            return { num, den, value: den ? num / den : 0 };
          }
          return undefined;
        };
        const ifd0 = entries(u32(t + 4));
        const date = val(ifd0.get(36867)) || val(ifd0.get(306));
        if (date) out.date_taken = String(date);
        const model = val(ifd0.get(272));
        if (model) out.camera = String(model).trim();
        const exifPtr = val(ifd0.get(0x8769));
        if (exifPtr) {
          const sub = entries(exifPtr);
          const f = val(sub.get(33437));
          if (f) out.aperture = `f/${f.value.toFixed(1)}`;
          const et = val(sub.get(33434));
          if (et) {
            if (et.num && et.den) out.shutter_speed = et.num === 1 ? `1/${et.den}s` : `${et.value.toFixed(4)}s`;
            else out.shutter_speed = `${et.value}s`;
          }
          const iso = val(sub.get(34855));
          if (iso !== undefined) out.iso = iso;
          const fl = val(sub.get(37386));
          if (fl) out.focal_length = `${Math.round(fl.value)}mm`;
          const lens = val(sub.get(42036));
          if (lens) out.lens = String(lens).trim();
        }
        break;
      }
      if (marker === 0xffda) break;
      o += 2 + len;
    }
    return out;
  }

  async function webCopy(blob) {
    const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    let w = bmp.width, hgt = bmp.height;
    if (w > MAX_W || hgt > MAX_H) {
      const r = Math.min(MAX_W / w, MAX_H / hgt);
      w = Math.floor(w * r); hgt = Math.floor(hgt * r);
    }
    let canvas;
    if (typeof OffscreenCanvas !== 'undefined') canvas = new OffscreenCanvas(w, hgt);
    else { canvas = document.createElement('canvas'); canvas.width = w; canvas.height = hgt; }
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bmp, 0, 0, w, hgt);
    bmp.close && bmp.close();
    if (canvas.convertToBlob) return canvas.convertToBlob({ type: 'image/jpeg', quality: QUALITY });
    return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', QUALITY));
  }

  // ---------- applying the phone's changes to the latest posts ----------
  /* ctx = { posts: {slug: data}, exists: Set(paths), writes: Map(path -> text|Blob|null),
   *         touched: Set(slug), refs: {ref: slug}, aliases: {old: new}, getBlob(id) } */
  function resolve(ctx, key) {
    if (!key) throw new OpError('no post given');
    let slug = key;
    if (key.startsWith('ref:')) {
      slug = ctx.refs[key.slice(4)];
      if (!slug) throw new OpError(`unknown post reference: ${key}`);
    }
    for (let i = 0; i < 20; i++) {
      if (ctx.posts[slug]) return slug;
      if (!ctx.aliases[slug]) break;
      slug = ctx.aliases[slug];
    }
    throw new OpError(`post not found: ${key}`);
  }
  function uniqueSlug(ctx, base) {
    let slug = base, n = 2;
    while (ctx.posts[slug] || ctx.exists.has(`metadata/${slug}.json`) || ctx.exists.has(`posts/${slug}.md`)) slug = `${base}_${n++}`;
    return slug;
  }
  async function addUploads(ctx, data, items) {
    const name = data.slug.replace(/^\d{8}_/, '');
    let nn = Math.max(0, ...data.photos.map((p) => { const m = /_(\d+)\.jpg$/.exec(p.web || ''); return m ? +m[1] : 0; }));
    const title = data.title || data.date;
    for (const it of items) {
      const rec = await ctx.getBlob(it.upload);
      if (!rec) throw new OpError('a photo is no longer on the phone');
      let web;
      do { nn++; web = `files/photoblog/${data.date}_${name}_${String(nn).padStart(2, '0')}.jpg`; } while (ctx.exists.has(web) || ctx.writes.has(web));
      let copy;
      try { copy = await webCopy(rec.blob); } catch (e) { throw new OpError(`could not read ${rec.name}: ${e.message}`); }
      const exif = readExif(await rec.blob.slice(0, 512 * 1024).arrayBuffer());
      const photo = { web, original: rec.name || 'photo.jpg', alt: title, caption: String(it.caption || ''), status: 'jpeg' };
      if (Object.keys(exif).length) photo.exif = exif;
      data.photos.push(photo);
      ctx.writes.set(web, copy);
      ctx.uploads[it.upload] = web;
    }
    numberAlts(data);
  }
  // a photo added in this same batch is still named by its upload on the phone
  const photoKey = (ctx, w) => (w && w.startsWith('local:') && ctx.uploads[w.slice(6)]) || w;
  function findPhoto(data, web) {
    const p = data.photos.find((x) => x.web === web);
    if (!p) throw new OpError(`photo not in post: ${web}`);
    return p;
  }

  const OPS = {
    async create_post(ctx, op) {
      const date = checkDate(op.date || new Date().toISOString().slice(0, 10));
      const title = (op.title || '').trim() || date;
      if (!(op.photos || []).length) throw new OpError('a post needs at least one photo');
      const slug = uniqueSlug(ctx, `${date.replace(/-/g, '')}_${slugName(title)}`);
      const data = { title, date, slug, caption: String(op.caption || ''), tags: cleanTags(op.tags), photos: [] };
      ctx.posts[slug] = data;
      try { await addUploads(ctx, data, op.photos); } catch (e) { delete ctx.posts[slug]; throw e; }
      if (op.ref) ctx.refs[op.ref] = slug;
      return [data, `Add post: ${title}`];
    },
    async update_post(ctx, op) {
      const slug = resolve(ctx, op.post);
      const data = ctx.posts[slug];
      const changed = [];
      if ('title' in op) {
        const t = (op.title || '').trim() || data.date;
        if (t !== data.title) { const old = data.title; data.title = t; numberAlts(data, old); changed.push('title'); }
      }
      if ('caption' in op && op.caption !== data.caption) { data.caption = String(op.caption); changed.push('caption'); }
      if ('tags' in op) {
        const tags = cleanTags(op.tags);
        if (JSON.stringify(tags) !== JSON.stringify(data.tags)) { data.tags = tags; changed.push('tags'); }
      }
      if ('date' in op) {
        const date = checkDate(op.date);
        if (date !== data.date) {
          data.date = date;
          const name = slug.replace(/^\d{8}_/, '');
          delete ctx.posts[slug];
          const ns = uniqueSlug(ctx, `${date.replace(/-/g, '')}_${name}`);
          ctx.writes.set(`metadata/${slug}.json`, null);
          ctx.writes.set(`posts/${slug}.md`, null);
          ctx.touched.delete(slug);
          ctx.aliases[slug] = ns;
          data.slug = ns;
          ctx.posts[ns] = data;
          changed.push('date');
        }
      }
      return [data, `Edit ${changed.join(', ') || 'nothing'}: ${data.title}`];
    },
    async update_photo(ctx, op) {
      const data = ctx.posts[resolve(ctx, op.post)];
      const p = findPhoto(data, photoKey(ctx, op.photo));
      if ('caption' in op) p.caption = String(op.caption);
      if ('alt' in op) p.alt = String(op.alt);
      return [data, `Edit photo caption: ${data.title}`];
    },
    async reorder_photos(ctx, op) {
      const data = ctx.posts[resolve(ctx, op.post)];
      const order = (op.order || []).map((w) => photoKey(ctx, w));
      const vis = data.photos.filter((p) => !p.deleted).map((p) => p.web);
      if (JSON.stringify([...order].sort()) !== JSON.stringify([...vis].sort())) throw new OpError('new order must list every photo in the post once');
      const by = Object.fromEntries(data.photos.map((p) => [p.web, p]));
      data.photos = order.map((w) => by[w]).concat(data.photos.filter((p) => p.deleted));
      numberAlts(data);
      return [data, `Reorder photos: ${data.title}`];
    },
    async add_photos(ctx, op) {
      const data = ctx.posts[resolve(ctx, op.post)];
      if (!(op.photos || []).length) throw new OpError('no photos to add');
      await addUploads(ctx, data, op.photos);
      return [data, `Add ${op.photos.length} photo(s): ${data.title}`];
    },
    async delete_photo(ctx, op) {
      const data = ctx.posts[resolve(ctx, op.post)];
      findPhoto(data, photoKey(ctx, op.photo)).deleted = true;
      if (data.photos.every((p) => p.deleted)) data.deleted = true;
      numberAlts(data);
      return [data, `Remove a photo: ${data.title}`];
    },
    async restore_photo(ctx, op) {
      const data = ctx.posts[resolve(ctx, op.post)];
      delete findPhoto(data, photoKey(ctx, op.photo)).deleted;
      delete data.deleted;
      numberAlts(data);
      return [data, `Restore a photo: ${data.title}`];
    },
    async delete_post(ctx, op) {
      const data = ctx.posts[resolve(ctx, op.post)];
      data.deleted = true;
      return [data, `Delete post: ${data.title}`];
    },
    async restore_post(ctx, op) {
      const data = ctx.posts[resolve(ctx, op.post)];
      delete data.deleted;
      if (data.photos.every((p) => p.deleted)) data.photos.forEach((p) => delete p.deleted);
      return [data, `Restore post: ${data.title}`];
    },
  };

  function collapse(descs) {
    const out = [];
    for (const d of descs) {
      if (out.length && out[out.length - 1][0] === d) out[out.length - 1][1]++;
      else out.push([d, 1]);
    }
    return out.map(([d, n]) => (n === 1 ? d : `${d} (${n} times)`));
  }
  function message(descs, batch) {
    const lines = collapse(descs);
    const subject = lines.length === 1 ? lines[0] : `Photoblog app: ${descs.length} changes`;
    const body = lines.length > 1 ? '\n\n' + lines.slice(0, 50).map((l) => `- ${l}`).join('\n') : '';
    return `${subject}${body}\n\nPhotoblog-Batch: ${batch}`;
  }

  /* Publish queued changes as one commit. items: [{op}] in order. opts.refs / opts.aliases: what the
   * phone already knows. Returns {commit, results: [{ok, slug, post, error}], uploads: {id: web}}. */
  async function publish(items, opts) {
    // a commit may have gone through last time even though the answer never arrived
    const pending = await kvGet('gh_pending_batch');
    if (pending) {
      const recent = await gh('GET', `${repoPath()}/commits?sha=${encodeURIComponent(config().branch)}&per_page=20`).catch(() => []);
      if (recent.some((c) => (c.commit && c.commit.message || '').includes(`Photoblog-Batch: ${pending.batch}`))) {
        await kvSet('gh_pending_batch', null);
        return { ...pending.result, recovered: true };
      }
      await kvSet('gh_pending_batch', null);
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      const { state: s } = await sync();
      const ctx = {
        posts: Object.fromEntries(Object.entries(s.posts).map(([k, v]) => [k, JSON.parse(JSON.stringify(v.data))])),
        exists: new Set(s.files.concat(Object.keys(s.posts).map((k) => `metadata/${k}.json`))),
        writes: new Map(), touched: new Set(), uploads: {},
        refs: { ...(opts.refs || {}) }, aliases: { ...(opts.aliases || {}) }, getBlob: opts.getBlob,
      };
      const results = [], descs = [];
      for (const it of items) {
        const fn = OPS[it.op.type];
        try {
          if (!fn) throw new OpError(`unknown change type: ${it.op.type}`);
          const [data, desc] = await fn(ctx, it.op);
          ctx.touched.add(data.slug);
          descs.push(desc);
          results.push({ ok: true, slug: data.slug, data });
        } catch (e) {
          if (!(e instanceof OpError)) throw e;
          results.push({ ok: false, error: e.message });
        }
      }
      for (const slug of ctx.touched) {
        const data = ctx.posts[slug];
        if (!data) continue;
        const text = jsonText(data);
        ctx.writes.set(`metadata/${slug}.json`, text);
        const md = markdown(JSON.parse(text));
        if (md) ctx.writes.set(`posts/${slug}.md`, md);
      }
      // the post as it ends up, for every result
      const fin = (r) => (r.ok ? { ok: true, slug: r.data.slug, post: { ...JSON.parse(jsonText(r.data)), slug: r.data.slug } } : r);
      const finalResults = results.map(fin);
      const batch = Math.random().toString(36).slice(2) + Date.now().toString(36);
      if (!descs.length || !ctx.writes.size) {
        return { commit: null, results: finalResults, uploads: ctx.uploads };
      }
      // blobs, tree, commit
      const tree = [];
      await pool(Array.from(ctx.writes.entries()), 4, async ([path, content]) => {
        if (content === null) {
          if (ctx.exists.has(path)) tree.push({ path, mode: '100644', type: 'blob', sha: null });
          return;
        }
        const body = content instanceof Blob ? { content: await blobToB64(content), encoding: 'base64' } : { content, encoding: 'utf-8' };
        const b = await gh('POST', `${repoPath()}/git/blobs`, body);
        tree.push({ path, mode: '100644', type: 'blob', sha: b.sha });
      });
      const t = await gh('POST', `${repoPath()}/git/trees`, { base_tree: s.tree, tree });
      if (t.sha === s.tree) return { commit: null, results: finalResults, uploads: ctx.uploads }; // changes cancelled out
      const msg = message(descs, batch);
      const c = await gh('POST', `${repoPath()}/git/commits`, { message: msg, tree: t.sha, parents: [s.commit] });
      const result = { commit: c.sha, results: finalResults, uploads: ctx.uploads, message: msg.split('\n\nPhotoblog-Batch')[0] };
      await kvSet('gh_pending_batch', { batch, result });
      try {
        await gh('PATCH', `${repoPath()}/git/refs/heads/${encodeURIComponent(config().branch)}`, { sha: c.sha, force: false });
      } catch (e) {
        await kvSet('gh_pending_batch', null);
        if (e.status === 422 || e.status === 409) continue; // GitHub moved on: start again from its latest commit
        throw e;
      }
      await kvSet('gh_pending_batch', null);
      // the phone's copy is now this commit
      for (const [path, content] of ctx.writes) {
        if (content === null) s.files = s.files.filter((f) => f !== path);
        else if (!s.files.includes(path) && !path.startsWith('metadata/')) s.files.push(path);
      }
      for (const [path] of ctx.writes) {
        const m = /^metadata\/(.+)\.json$/.exec(path);
        if (m && ctx.writes.get(path) === null) delete s.posts[m[1]];
      }
      for (const slug of ctx.touched) if (ctx.posts[slug]) s.posts[slug] = { sha: null, data: { ...JSON.parse(jsonText(ctx.posts[slug])), slug } };
      s.commit = c.sha; s.tree = t.sha;
      state = s;
      await kvSet('gh_state', s);
      return result;
    }
    throw new HttpError('GitHub kept changing while publishing; will try again', 0);
  }

  function rawUrl(web) {
    const c = config();
    const ref = state && state.commit ? state.commit : c.branch;
    return `${c.raw}/${c.owner}/${c.repo}/${ref}/${web.split('/').map(encodeURIComponent).join('/')}`;
  }
  function liveUrl(slug) {
    const m = /^(\d{8})_(.+)$/.exec(slug || '');
    return m ? `${config().site}${m[1]}-${m[2].replace(/_/g, '-')}/` : config().site;
  }

  window.PBGitHub = { config, saveConfig, checkAccess, sync, loadState, publish, rawUrl, liveUrl,
    markdown, jsonText, readExif, HttpError, get state() { return state; } };
})();

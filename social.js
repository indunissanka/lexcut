'use strict';
// Upload the edit to YouTube or TikTok with your own accounts (server side: social.py).
// Sign-in happens on Google's / TikTok's own pages; tokens stay on this Mac and never reach the page.
(() => {
  const $ = s => document.querySelector(s);
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const NAME = { youtube: 'YouTube', tiktok: 'TikTok' };
  const SIZES = {
    youtube: [['1920x1080', 'Landscape 1920×1080 (YouTube video)'], ['1080x1920', 'Vertical 1080×1920 (YouTube Shorts)'], ['0x0', 'Project size']],
    tiktok: [['1080x1920', 'Vertical 1080×1920 (best for TikTok)'], ['0x0', 'Project size']],
  };
  const SETUP = {
    youtube: `<ol>
<li>Open <a href="https://console.cloud.google.com/" target="_blank" rel="noopener">Google Cloud Console</a> and create a project.</li>
<li>APIs &amp; Services → Library: turn on <b>YouTube Data API v3</b>.</li>
<li>OAuth consent screen (Google Auth Platform): choose <b>External</b> and add your Google account under <b>Test users</b>.</li>
<li>Credentials → Create credentials → OAuth client ID → application type <b>Desktop app</b>. Paste its client ID and client secret below.</li></ol>
<p class="muted">Until Google reviews your project, YouTube locks every video it uploads as <b>private</b>. To post public videos, apply for the YouTube API audit in Google Cloud.</p>`,
    tiktok: `<ol>
<li>Open <a href="https://developers.tiktok.com/apps" target="_blank" rel="noopener">TikTok for Developers → Manage apps</a> and create an app.</li>
<li>Add the products <b>Login Kit</b> and <b>Content Posting API</b> (turn on <b>Direct Post</b>).</li>
<li>In Login Kit choose the <b>Desktop</b> platform and add the redirect URI shown below.</li>
<li>Add the scopes <b>user.info.basic</b>, <b>video.upload</b> and <b>video.publish</b>. If the app is in Sandbox, add your TikTok account as a target user.</li>
<li>Paste the app's client key and client secret below.</li></ol>
<p class="muted">Until TikTok reviews your app, it can only post to <b>private</b> TikTok accounts (and 5 accounts a day). "Send to TikTok drafts" works on any account: you finish the post in the TikTok app.</p>`,
  };

  const st = document.createElement('style');
  st.textContent = `#so-dialog{width:560px;max-width:94vw}#so-dialog .so-tabs{display:flex;gap:6px;margin-bottom:10px}
#so-dialog .so-tabs button.on{background:var(--accent,#5b7cfa);color:#fff}#so-dialog .so-acc{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 10px;border:1px solid #3a3d46;border-radius:6px}
#so-dialog .so-acc .spacer{flex:1}#so-dialog input[type=text],#so-dialog input[type=password],#so-dialog textarea,#so-dialog select{width:100%;box-sizing:border-box}
#so-dialog textarea{min-height:60px}#so-dialog ol{padding-left:18px;margin:6px 0}#so-dialog li{margin:3px 0}#so-dialog .muted{color:#9aa;font-size:12px}
#so-dialog .so-checks label{display:inline-flex;align-items:center;gap:4px;margin-right:12px}#so-bar{height:6px;background:#2a2c33;border-radius:3px;overflow:hidden;margin-top:8px}
#so-bar div{height:100%;width:0;background:var(--accent,#5b7cfa);transition:width .3s}#so-dialog .so-box{border:1px solid #3a3d46;border-radius:6px;padding:8px 10px;margin-top:8px}
#so-dialog .so-uri{display:flex;gap:6px}#so-dialog .so-uri input{flex:1}`;
  document.head.append(st);

  const dlg = document.createElement('dialog');
  dlg.id = 'so-dialog';
  dlg.innerHTML = `<h3>Upload to YouTube or TikTok</h3>
<div class="so-tabs"><button type="button" data-p="youtube">YouTube</button><button type="button" data-p="tiktok">TikTok</button></div>
<div class="so-acc" id="so-acc"></div>
<div class="so-box" id="so-setup" hidden>
  <div id="so-steps"></div>
  <label id="so-id-l">Client ID</label><input type="text" id="so-id" autocomplete="off" spellcheck="false">
  <label id="so-secret-l">Client secret</label><input type="password" id="so-secret" autocomplete="new-password" placeholder="kept on this Mac only">
  <label>Redirect URI</label><div class="so-uri"><input type="text" id="so-uri" readonly><button type="button" id="so-copy">Copy</button></div>
  <div class="row"><button type="button" class="primary" id="so-save">Save</button><button type="button" id="so-setup-close">Close</button></div>
</div>
<div id="so-form">
  <label>Video size</label><select id="so-size"></select>
  <label id="so-title-l">Title</label><input type="text" id="so-title" maxlength="2200">
  <div id="so-yt">
    <label>Description</label><textarea id="so-desc" maxlength="5000"></textarea>
    <label>Tags (separate with commas)</label><input type="text" id="so-tags">
    <label>Who can watch</label><select id="so-yt-privacy"><option value="private">Private</option><option value="unlisted">Unlisted (anyone with the link)</option><option value="public">Public</option></select>
    <label>Is this video made for kids?</label>
    <div class="so-checks"><label><input type="radio" name="so-kids" value="no"> No</label><label><input type="radio" name="so-kids" value="yes"> Yes, it's made for kids</label></div>
  </div>
  <div id="so-tt">
    <div class="so-checks" style="margin-top:8px"><label><input type="radio" name="so-mode" value="direct" checked> Post directly</label><label><input type="radio" name="so-mode" value="inbox"> Send to TikTok drafts (finish in the app)</label></div>
    <div id="so-tt-direct">
      <label>Who can view this video</label><select id="so-tt-privacy"></select>
      <label>Allow people to</label>
      <div class="so-checks"><label><input type="checkbox" id="so-comment"> Comment</label><label><input type="checkbox" id="so-duet"> Duet</label><label><input type="checkbox" id="so-stitch"> Stitch</label></div>
      <label>Content disclosure</label>
      <div class="so-checks"><label><input type="checkbox" id="so-own"> Promotes my own brand</label><label><input type="checkbox" id="so-branded"> Branded content (paid partnership)</label><label><input type="checkbox" id="so-aigc"> Made with AI</label></div>
      <p class="muted" id="so-consent"></p>
    </div>
  </div>
  <p class="muted" id="so-note"></p>
  <div id="so-bar"><div></div></div>
  <p id="so-msg"></p>
</div>
<div class="row"><button type="button" class="primary" id="so-go">Upload</button><button type="button" id="so-close">Close</button></div>`;
  document.body.append(dlg);

  let plat = localStorage.getItem('oc-social-platform') || 'youtube', status = {}, creator = null, busy = false, jobId = null;
  const msg = (t, err) => { $('#so-msg').innerHTML = t; $('#so-msg').style.color = err ? '#f88' : ''; };
  const bar = f => { $('#so-bar div').style.width = Math.round(Math.max(0, Math.min(1, f)) * 100) + '%'; };
  async function call(path, opts) {
    const r = await fetch('/api/social/' + path, opts);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || r.statusText);
    return j;
  }
  const post = (path, body) => call(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });

  async function refresh() {
    try { status = await call('status'); } catch (e) { msg('Could not reach the LexCut server: ' + esc(e.message), true); return; }
    render();
    if (plat === 'tiktok' && status.tiktok && status.tiktok.connected && !creator) loadCreator();
  }
  async function loadCreator() {
    try { creator = await call('tiktok/creator'); } catch (e) { creator = null; msg('TikTok: ' + esc(e.message), true); }
    render();
  }

  function render() {
    for (const b of dlg.querySelectorAll('.so-tabs button')) b.classList.toggle('on', b.dataset.p === plat);
    const s = status[plat] || {};
    const acc = $('#so-acc');
    if (!s.configured) acc.innerHTML = `<span>To upload to ${NAME[plat]}, first add your own ${NAME[plat]} developer app (one time).</span><span class="spacer"></span><button type="button" id="so-setup-btn" class="primary">Set up…</button>`;
    else if (!s.connected) acc.innerHTML = `<span>Not connected.</span><span class="spacer"></span><button type="button" id="so-connect" class="primary">Connect ${NAME[plat]}…</button><button type="button" id="so-setup-btn">App settings…</button>`;
    else acc.innerHTML = `<span>Posting as <b>${esc(plat === 'tiktok' && creator ? (creator.creator_nickname || s.account) : s.account)}</b></span><span class="spacer"></span><button type="button" id="so-disconnect">Disconnect</button><button type="button" id="so-setup-btn">App settings…</button>`;
    const bind = (id, fn) => { const el = $('#' + id); if (el) el.onclick = fn; };
    bind('so-setup-btn', openSetup); bind('so-connect', connect); bind('so-disconnect', disconnect);
    $('#so-steps').innerHTML = SETUP[plat];
    $('#so-id-l').textContent = plat === 'tiktok' ? 'Client key' : 'Client ID';
    $('#so-uri').value = s.redirect_uri || '';
    const keep = $('#so-size').value;
    $('#so-size').innerHTML = SIZES[plat].map(([v, t]) => `<option value="${v}">${t}</option>`).join('');
    if (SIZES[plat].some(([v]) => v === keep)) $('#so-size').value = keep;
    $('#so-yt').hidden = plat !== 'youtube';
    $('#so-tt').hidden = plat !== 'tiktok';
    $('#so-title-l').textContent = plat === 'tiktok' ? 'Caption' : 'Title';
    $('#so-title').maxLength = plat === 'tiktok' ? 2200 : 100;
    if (plat === 'tiktok') renderTikTok();
    $('#so-note').textContent = plat === 'youtube'
      ? 'Until Google reviews your Cloud project, YouTube keeps uploads private whatever you choose here.'
      : 'Until TikTok reviews your app, direct posts only work on a private TikTok account. Use "Send to TikTok drafts" for a public account.';
    $('#so-go').disabled = busy || !s.connected;
    $('#so-close').textContent = busy ? 'Cancel upload' : 'Close';
  }
  function renderTikTok() {
    const direct = dlg.querySelector('input[name=so-mode]:checked').value === 'direct';
    $('#so-tt-direct').hidden = !direct;
    const sel = $('#so-tt-privacy'), keep = sel.value;
    const opts = (creator && creator.privacy_level_options) || [];
    const label = { PUBLIC_TO_EVERYONE: 'Everyone', MUTUAL_FOLLOW_FRIENDS: 'Friends (followers you follow back)', FOLLOWER_OF_CREATOR: 'Followers', SELF_ONLY: 'Only me' };
    sel.innerHTML = '<option value="">Choose…</option>' + opts.map(o => `<option value="${o}">${label[o] || o}</option>`).join('');
    if (opts.includes(keep)) sel.value = keep;
    const branded = $('#so-branded').checked;
    for (const o of sel.options) if (o.value === 'SELF_ONLY') { o.disabled = branded; if (branded) o.textContent = 'Only me (not allowed for branded content)'; }
    if (branded && sel.value === 'SELF_ONLY') sel.value = '';
    for (const [id, k] of [['so-comment', 'comment_disabled'], ['so-duet', 'duet_disabled'], ['so-stitch', 'stitch_disabled']]) {
      const off = !!(creator && creator[k]);
      $('#' + id).disabled = off;
      if (off) $('#' + id).checked = false;
    }
    const music = '<a href="https://www.tiktok.com/legal/page/global/music-usage-confirmation/en" target="_blank" rel="noopener">Music Usage Confirmation</a>';
    const bc = '<a href="https://www.tiktok.com/legal/page/global/bc-policy/en" target="_blank" rel="noopener">Branded Content Policy</a>';
    $('#so-consent').innerHTML = `By posting, you agree to TikTok's ${branded ? bc + ' and ' : ''}${music}.` +
      (branded ? ' Your video will be labeled "Paid partnership".' : $('#so-own').checked ? ' Your video will be labeled "Promotional content".' : '');
  }
  dlg.addEventListener('change', e => { if (plat === 'tiktok' && e.target.closest('#so-tt')) renderTikTok(); });

  function openSetup() {
    const s = status[plat] || {};
    $('#so-id').value = s.client_id || '';
    $('#so-secret').value = '';
    $('#so-secret').placeholder = s.configured ? 'saved (type to replace)' : 'kept on this Mac only';
    $('#so-setup').hidden = false;
  }
  $('#so-setup-close').onclick = () => { $('#so-setup').hidden = true; };
  $('#so-copy').onclick = () => { navigator.clipboard.writeText($('#so-uri').value); msg('Redirect URI copied.'); };
  $('#so-save').onclick = async () => {
    const id = $('#so-id').value.trim(), secret = $('#so-secret').value.trim();
    if (!id || (!secret && !(status[plat] || {}).configured)) return msg('Paste both the ' + $('#so-id-l').textContent.toLowerCase() + ' and the client secret.', true);
    try { status = await post(plat + '/app', { client_id: id, client_secret: secret }); $('#so-setup').hidden = true; msg('Saved. Now click Connect.'); render(); }
    catch (e) { msg(esc(e.message), true); }
  };

  async function connect() {
    let url;
    try { url = (await call(plat + '/login')).url; } catch (e) { return msg(esc(e.message), true); }
    window.open(url, '_blank');
    msg(`Sign in to ${NAME[plat]} in the new tab, then come back here.`);
    const p = plat, until = Date.now() + 5 * 60e3;
    while (Date.now() < until && dlg.open) {
      await new Promise(r => setTimeout(r, 2000));
      try { status = await call('status'); } catch { continue; }
      if (status[p] && status[p].connected) { msg(`Connected to ${NAME[p]}.`); creator = null; refresh(); return; }
    }
  }
  async function disconnect() {
    if (!confirm(`Disconnect ${NAME[plat]}? LexCut will forget this account's sign-in.`)) return;
    try { status = await post(plat + '/disconnect'); creator = null; msg('Disconnected.'); render(); } catch (e) { msg(esc(e.message), true); }
  }

  function meta() {
    const title = $('#so-title').value.trim();
    if (plat === 'youtube') {
      if (!title) throw new Error('Type a title.');
      const kids = dlg.querySelector('input[name=so-kids]:checked');
      if (!kids) throw new Error('Choose whether the video is made for kids (YouTube requires it).');
      return { title, description: $('#so-desc').value, tags: $('#so-tags').value, privacy: $('#so-yt-privacy').value, kids: kids.value === 'yes' };
    }
    const mode = dlg.querySelector('input[name=so-mode]:checked').value;
    if (mode === 'inbox') return { mode };
    if (!creator) throw new Error('TikTok account details are not loaded yet. Try again in a moment.');
    const privacy = $('#so-tt-privacy').value;
    if (!privacy) throw new Error('Choose who can view the TikTok video.');
    const max = creator.max_video_post_duration_sec;
    if (max && totalDur() > max) throw new Error(`This TikTok account can post videos up to ${max} seconds. The edit is ${Math.ceil(totalDur())} seconds.`);
    return { mode, title, privacy, comment: $('#so-comment').checked, duet: $('#so-duet').checked, stitch: $('#so-stitch').checked,
             own_brand: $('#so-own').checked, branded: $('#so-branded').checked, aigc: $('#so-aigc').checked };
  }

  async function upload() {
    let m;
    try { m = meta(); } catch (e) { return msg(esc(e.message), true); }
    const [w, h] = $('#so-size').value.split('x').map(Number);
    busy = true; render(); bar(0);
    try {
      const { blob } = await renderVideo({ fmt: 'mp4-h264', w, h, fps: 30, status: t => msg(esc(t)) });
      msg('Sending the video to the LexCut server…');
      const sid = (await call('stage', { method: 'POST', body: blob })).id;
      jobId = (await post('upload', { platform: plat, stage: sid, meta: m })).id;
      msg(`Uploading to ${NAME[plat]}…`);
      for (;;) {
        await new Promise(r => setTimeout(r, 1500));
        const j = await call('job?id=' + jobId);
        bar(j.progress || 0);
        if (j.state === 'running') { msg(`Uploading to ${NAME[plat]}… ${Math.round((j.progress || 0) * 100)}%`); continue; }
        if (j.state === 'failed') throw new Error(j.error || 'Upload failed.');
        msg(esc(j.message || 'Done.') + (j.url ? ` <a href="${esc(j.url)}" target="_blank" rel="noopener">Open the video</a>` : '') +
            (j.studio ? ` · <a href="${esc(j.studio)}" target="_blank" rel="noopener">Edit in YouTube Studio</a>` : ''));
        break;
      }
    } catch (e) {
      msg('Upload failed: ' + esc(e.message), true);
    } finally {
      busy = false; jobId = null; render();
    }
  }

  for (const b of dlg.querySelectorAll('.so-tabs button')) b.onclick = () => {
    if (busy) return;
    plat = b.dataset.p; localStorage.setItem('oc-social-platform', plat);
    $('#so-setup').hidden = true; msg(''); bar(0); render();
    if (plat === 'tiktok' && (status.tiktok || {}).connected && !creator) loadCreator();
  };
  $('#so-go').onclick = upload;
  $('#so-close').onclick = async () => {
    if (busy && jobId) { await post('cancel', { id: jobId }).catch(() => {}); msg('Cancelling…'); return; }
    if (!busy) dlg.close();
  };
  dlg.addEventListener('cancel', e => { if (busy) e.preventDefault(); });
  addEventListener('storage', e => { if (e.key === 'oc-social-ping' && dlg.open) refresh(); });
  $('#btn-upload').onclick = () => { msg(''); bar(0); dlg.showModal(); refresh(); };
})();

(() => {
  'use strict';

  const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
  const DEFAULT_MODEL = 'gemini-3.8-flash';
  const MAX_IMAGE_SIDE = 1600;       // downscale snapshots to keep requests small
  const MAX_HISTORY_MESSAGES = 20;   // text turns kept for follow-up context
  const STORE = { key: 'tutor.geminiKey', model: 'tutor.geminiModel', level: 'tutor.level' };
  const OLD_KEYS = ['tutor.groqKey', 'tutor.model']; // from the Groq version; cleared on load

  const $ = (id) => document.getElementById(id);
  const els = {
    settingsBtn: $('settingsBtn'), settingsDialog: $('settingsDialog'), settingsForm: $('settingsForm'),
    keyInput: $('keyInput'), modelInput: $('modelInput'), levelInput: $('levelInput'),
    forgetKeyBtn: $('forgetKeyBtn'),
    shareBtn: $('shareBtn'), stopBtn: $('stopBtn'), uploadInput: $('uploadInput'), uploadLabel: $('uploadLabel'),
    analyzeBtn: $('analyzeBtn'), shareStatus: $('shareStatus'),
    preview: $('preview'), stillPreview: $('stillPreview'), stageEmpty: $('stageEmpty'), canvas: $('captureCanvas'),
    messages: $('messages'), chatForm: $('chatForm'), chatInput: $('chatInput'), sendBtn: $('sendBtn'),
    attachSnap: $('attachSnap'), clearBtn: $('clearBtn'),
  };

  // ---------- storage (localStorage can throw in private modes) ----------
  const store = {
    get(k) { try { return localStorage.getItem(k) || ''; } catch { return ''; } },
    set(k, v) { try { v ? localStorage.setItem(k, v) : localStorage.removeItem(k); } catch { /* ignore */ } },
  };
  const getKey = () => store.get(STORE.key).trim();
  const getModel = () => store.get(STORE.model).trim() || DEFAULT_MODEL;
  const getLevel = () => store.get(STORE.level).trim();

  // ---------- state ----------
  let stream = null;          // MediaStream from getDisplayMedia
  let uploadedImage = null;   // data URL from upload/paste when not sharing
  let history = [];           // [{role, content}] text-only conversation for context
  let busy = false;

  // ---------- system prompt ----------
  function systemPrompt() {
    const level = getLevel();
    return [
      'You are Tutor, a patient, encouraging tutor for students. The student shares a screenshot of their schoolwork (an online assignment, quiz, worksheet, reading, or problem set) and asks for help.',
      level ? `The student's level: ${level}. Pitch explanations at that level.` : '',
      '',
      'Your goal is for the student to understand the material and complete the work themselves.',
      '- Explain concepts clearly, with small worked examples that are similar to, but not the same as, the actual questions.',
      '- Break each task into concrete steps and guide the student through them, asking them to try the next step.',
      '- When the student shares their own attempt, check it, point out what is right, and give hints toward fixing mistakes.',
      '- Do not simply hand over final answers to graded questions or write essays for the student to submit. If they ask for that, kindly offer to walk through it together instead.',
      '- You cannot click, type, or submit anything on the student\'s computer. Never claim you did.',
      '- If the screenshot is unreadable or cut off, say what you can see and ask them to scroll or zoom.',
      '',
      'Formatting: use short Markdown with headings (###), numbered steps, and **bold** for key terms. Write math in plain text (e.g. x^2 + 3x = 10), not LaTeX. Keep replies focused and skimmable.',
    ].filter(Boolean).join('\n');
  }

  const RUNDOWN_PROMPT = [
    'Here is a snapshot of my screen. Please give me:',
    '### What this assignment is',
    'A short rundown: the subject, what it is asking me to do, how many parts or questions you can see, and anything important like instructions, requirements, or due dates.',
    '### Key ideas you need',
    'The concepts or skills involved, briefly explained.',
    '### Step-by-step plan',
    'A numbered plan for working through it myself, with a hint for how to start the first question.',
    'End by asking me which part I want to start with.',
  ].join('\n');

  // ---------- markdown (escape first, then a small safe subset) ----------
  function escapeHtml(s) {
    return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function inline(s) {
    return s
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  }
  function renderMarkdown(src) {
    const lines = escapeHtml(src).split('\n');
    let html = '';
    let list = null;   // 'ol' | 'ul'
    let para = [];
    let inCode = false;
    let code = [];
    const flushPara = () => { if (para.length) { html += `<p>${inline(para.join('<br>'))}</p>`; para = []; } };
    const closeList = () => { if (list) { html += `</${list}>`; list = null; } };

    for (const raw of lines) {
      const line = raw.replace(/\s+$/, '');
      if (/^```/.test(line)) {
        if (inCode) { html += `<pre><code>${code.join('\n')}</code></pre>`; code = []; inCode = false; }
        else { flushPara(); closeList(); inCode = true; }
        continue;
      }
      if (inCode) { code.push(raw); continue; }

      let m;
      if (!line.trim()) { flushPara(); closeList(); continue; }
      if ((m = line.match(/^(#{1,6})\s+(.*)$/))) {
        flushPara(); closeList();
        const tag = m[1].length <= 3 ? 'h3' : 'h4';
        html += `<${tag}>${inline(m[2])}</${tag}>`;
        continue;
      }
      if ((m = line.match(/^\s*(\d+)[.)]\s+(.*)$/))) {
        flushPara();
        if (list !== 'ol') { closeList(); html += '<ol>'; list = 'ol'; }
        html += `<li>${inline(m[2])}</li>`;
        continue;
      }
      if ((m = line.match(/^\s*[-*•]\s+(.*)$/))) {
        flushPara();
        if (list !== 'ul') { closeList(); html += '<ul>'; list = 'ul'; }
        html += `<li>${inline(m[1])}</li>`;
        continue;
      }
      closeList();
      para.push(line);
    }
    if (inCode) html += `<pre><code>${code.join('\n')}</code></pre>`;
    flushPara(); closeList();
    return html;
  }

  // Reasoning models may emit <think>…</think>; hide it, including an unfinished block mid-stream.
  function stripThinking(text) {
    return text.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/<think>[\s\S]*$/, '').trimStart();
  }

  // ---------- chat UI ----------
  function addMessage(role, html, extraClass = '') {
    const div = document.createElement('div');
    div.className = `msg ${role} ${extraClass}`.trim();
    div.innerHTML = html;
    els.messages.appendChild(div);
    els.messages.scrollTop = els.messages.scrollHeight;
    return div;
  }
  function addUserMessage(text, withSnap) {
    const div = addMessage('user', '');
    div.textContent = text;
    if (withSnap) {
      const tag = document.createElement('span');
      tag.className = 'snap-tag';
      tag.textContent = '📷 snapshot attached';
      div.appendChild(tag);
    }
  }
  function addError(text) { addMessage('error', escapeHtml(text), ''); }

  function setBusy(b) {
    busy = b;
    els.sendBtn.disabled = b;
    updateAnalyzeState();
  }

  // ---------- screen sharing ----------
  function hasSource() { return Boolean(stream) || Boolean(uploadedImage); }

  function updateAnalyzeState() {
    els.analyzeBtn.disabled = busy || !hasSource();
    els.attachSnap.disabled = !hasSource();
    if (!hasSource()) els.attachSnap.checked = false;
  }

  function showStage(mode) {
    els.preview.hidden = mode !== 'video';
    els.stillPreview.hidden = mode !== 'image';
    els.stageEmpty.hidden = mode !== 'empty';
  }

  async function startShare() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
      addError('Screen sharing isn\'t supported in this browser (most phones and tablets don\'t allow it). Use "Upload screenshot" instead, or open Tutor in Chrome, Edge, or Firefox on a computer.');
      return;
    }
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 5 }, audio: false });
    } catch (err) {
      if (err && err.name !== 'NotAllowedError') addError(`Couldn't start screen sharing: ${err.message || err}`);
      return;
    }
    uploadedImage = null;
    els.preview.srcObject = stream;
    showStage('video');
    els.shareStatus.textContent = 'Sharing';
    els.shareStatus.classList.add('live');
    els.shareBtn.textContent = 'Change what\'s shared';
    els.stopBtn.hidden = false;
    els.attachSnap.checked = true;
    stream.getVideoTracks()[0].addEventListener('ended', stopShare);
    updateAnalyzeState();
  }

  function stopShare() {
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null;
    els.preview.srcObject = null;
    els.shareStatus.textContent = uploadedImage ? 'Screenshot' : 'Not sharing';
    els.shareStatus.classList.remove('live');
    els.shareBtn.textContent = 'Share screen';
    els.stopBtn.hidden = true;
    showStage(uploadedImage ? 'image' : 'empty');
    updateAnalyzeState();
  }

  function useImageFile(file) {
    if (!file || !file.type.startsWith('image/')) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        uploadedImage = drawToDataUrl(img, img.naturalWidth, img.naturalHeight);
        if (stream) stopShare();
        els.stillPreview.src = uploadedImage;
        showStage('image');
        els.shareStatus.textContent = 'Screenshot';
        els.attachSnap.checked = true;
        updateAnalyzeState();
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  }

  function drawToDataUrl(source, w, h) {
    const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(w, h));
    const cw = Math.round(w * scale);
    const ch = Math.round(h * scale);
    els.canvas.width = cw;
    els.canvas.height = ch;
    const ctx = els.canvas.getContext('2d');
    ctx.drawImage(source, 0, 0, cw, ch);
    return els.canvas.toDataURL('image/jpeg', 0.85);
  }

  async function captureSnapshot() {
    if (stream) {
      const v = els.preview;
      if (!v.videoWidth) {
        await new Promise((r) => v.addEventListener('loadeddata', r, { once: true }));
      }
      return drawToDataUrl(v, v.videoWidth, v.videoHeight);
    }
    return uploadedImage;
  }

  // ---------- Gemini (Google AI Studio) ----------
  async function askTutor(userText, { withSnap, label }) {
    const key = getKey();
    if (!key) {
      addError('Add your Google AI Studio API key in Settings first.');
      openSettings();
      return;
    }

    setBusy(true);
    addUserMessage(label || userText, withSnap);
    const reply = addMessage('assistant', '<span class="typing"><span></span><span></span><span></span></span>');

    let image = null;
    if (withSnap) {
      try { image = await captureSnapshot(); } catch (err) { /* handled below */ }
      if (!image) {
        reply.remove();
        addError('Couldn\'t grab a snapshot. Try sharing your screen again.');
        setBusy(false);
        return;
      }
    }

    // Only the newest turn carries an image; older turns are sent as text.
    const newParts = [{ text: userText }];
    if (image) {
      const [, mimeType, data] = image.match(/^data:([^;]+);base64,(.*)$/) || [];
      newParts.push({ inline_data: { mime_type: mimeType || 'image/jpeg', data } });
    }

    const contents = [
      ...history.slice(-MAX_HISTORY_MESSAGES).map((m) => ({ role: m.role, parts: [{ text: m.content }] })),
      { role: 'user', parts: newParts },
    ];

    const url = `${GEMINI_BASE}/${encodeURIComponent(getModel())}:streamGenerateContent?alt=sse`;

    let full = '';
    let blocked = '';
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt() }] },
          contents,
          generationConfig: { temperature: 0.4 },
        }),
      });

      if (!res.ok) throw new Error(await describeError(res));

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const line of lines) {
          const t = line.trim();
          if (!t.startsWith('data:')) continue;
          let json;
          try { json = JSON.parse(t.slice(5).trim()); } catch { continue; }
          if (json.error) throw new Error(json.error.message || 'Gemini returned an error.');
          if (json.promptFeedback?.blockReason) blocked = json.promptFeedback.blockReason;
          const cand = json.candidates?.[0];
          if (cand?.finishReason === 'SAFETY' || cand?.finishReason === 'PROHIBITED_CONTENT') blocked = cand.finishReason;
          // Skip "thought" parts from thinking models; show only the answer text.
          const delta = (cand?.content?.parts || []).filter((p) => p.text && !p.thought).map((p) => p.text).join('');
          if (delta) {
            full += delta;
            const visible = stripThinking(full);
            if (visible) {
              reply.innerHTML = renderMarkdown(visible);
              els.messages.scrollTop = els.messages.scrollHeight;
            }
          }
        }
      }

      const answer = stripThinking(full).trim();
      if (!answer) {
        throw new Error(blocked
          ? `Gemini declined to answer (${blocked}). Try rephrasing or sharing a different part of the screen.`
          : 'The model returned an empty reply. Try again.');
      }
      reply.innerHTML = renderMarkdown(answer);

      const note = image ? `${label || userText}\n\n[A screenshot of my screen was attached to this message.]` : userText;
      history.push({ role: 'user', content: note }, { role: 'model', content: answer });
    } catch (err) {
      if (!stripThinking(full).trim()) reply.remove();
      const msg = err instanceof TypeError ? 'Couldn\'t reach Google. Check your internet connection.' : (err.message || String(err));
      addError(msg);
    } finally {
      setBusy(false);
      els.messages.scrollTop = els.messages.scrollHeight;
    }
  }

  async function describeError(res) {
    let msg = '';
    let status = '';
    try {
      const err = (await res.json())?.error || {};
      msg = err.message || '';
      status = err.status || '';
    } catch { /* ignore */ }
    if (/api key/i.test(msg) || res.status === 401 || res.status === 403) {
      return `Google rejected the API key${msg ? ` (${msg})` : ''}. Check it in Settings.`;
    }
    if (res.status === 429 || status === 'RESOURCE_EXHAUSTED') {
      return 'Gemini rate limit or quota reached. Wait a minute and try again.';
    }
    if (res.status === 404 || /model/i.test(msg) && /not (found|supported)/i.test(msg)) {
      return `Model problem: ${msg || 'model not found'}. Check the model name in Settings.`;
    }
    if (res.status === 413) return 'The snapshot was too large. Try sharing a smaller window.';
    return `Gemini error ${res.status}${msg ? `: ${msg}` : ''}`;
  }

  // ---------- settings ----------
  function openSettings() {
    els.keyInput.value = getKey();
    els.modelInput.value = getModel();
    els.levelInput.value = getLevel();
    els.settingsDialog.showModal();
    (getKey() ? els.levelInput : els.keyInput).focus();
  }

  els.settingsBtn.addEventListener('click', openSettings);
  els.settingsDialog.addEventListener('close', () => {
    if (els.settingsDialog.returnValue !== 'save') return;
    store.set(STORE.key, els.keyInput.value.trim());
    const model = els.modelInput.value.trim();
    store.set(STORE.model, model && model !== DEFAULT_MODEL ? model : '');
    store.set(STORE.level, els.levelInput.value.trim());
  });
  els.forgetKeyBtn.addEventListener('click', () => {
    store.set(STORE.key, '');
    els.keyInput.value = '';
    els.keyInput.focus();
  });

  // ---------- wiring ----------
  els.shareBtn.addEventListener('click', startShare);
  els.stopBtn.addEventListener('click', stopShare);
  els.uploadInput.addEventListener('change', () => { useImageFile(els.uploadInput.files[0]); els.uploadInput.value = ''; });
  document.addEventListener('paste', (e) => {
    const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'));
    if (item) { e.preventDefault(); useImageFile(item.getAsFile()); }
  });

  els.analyzeBtn.addEventListener('click', () => {
    if (!busy) askTutor(RUNDOWN_PROMPT, { withSnap: true, label: 'Explain what\'s on my screen.' });
  });

  els.chatForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = els.chatInput.value.trim();
    if (!text || busy) return;
    els.chatInput.value = '';
    autoGrow();
    askTutor(text, { withSnap: els.attachSnap.checked && hasSource() });
  });
  els.chatInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      els.chatForm.requestSubmit();
    }
  });
  function autoGrow() {
    els.chatInput.style.height = 'auto';
    els.chatInput.style.height = `${Math.min(els.chatInput.scrollHeight, 160)}px`;
  }
  els.chatInput.addEventListener('input', autoGrow);

  els.clearBtn.addEventListener('click', () => {
    history = [];
    [...els.messages.querySelectorAll('.msg:not(.intro)')].forEach((n) => n.remove());
  });

  OLD_KEYS.forEach((k) => store.set(k, ''));
  updateAnalyzeState();
  if (!getKey()) setTimeout(openSettings, 300);
})();

/*
 * Kairos browser body: a phone or laptop as Kairos's body, with nothing to
 * install. The page connects to the brain's /ws/audio like the Python bridge
 * does: it streams the microphone (16 kHz, 16-bit mono PCM), shows the four
 * cues on a face, speaks Kairos's lines (the browser's own voice, or the
 * brain's MP3 when it sends one), reports when each line played, and has the
 * controls a facilitator needs. See docs/browser-body.md.
 *
 * Address-bar options: ws=URL (another brain), record=1 (record the session),
 * voice=browser (always the browser's voice), notice=0 or notice=TEXT (the
 * recording notice), and condition settings: label=, nod=1, disclosure=nonverbal,
 * timing_gate=1, min_gap=S, threshold=X, lang=CODE, balance=1, friction=1.
 */
(() => {
  'use strict';

  const MIC_RATE = 16000;
  const FRAME_MS = 100;
  const MIC_GAP_MS = 500; // the mic stays paused this long after Kairos stops talking
  const ANSWER_WINDOW_MS = 6000; // `thinking` this soon after a call-on means an answer is coming
  const AUDIO_WAIT_MS = 300; // how long a line waits for the brain's MP3 before the browser voice says it
  const RECONNECT_MS = 2000;
  const DEFAULT_NOTICE = "I'm keeping a transcript of this session, not audio.";
  // What the participant is called: Kairos, unless the brain says in `ready` that it goes by
  // another name (its KAIROS_NAME), with the spellings it is also heard as.
  const DEFAULT_NAME = 'Kairos';
  // Must match _DEFAULT_NAME_ALTS in server/wakeWord.ts (and NAME_ALTS in the bridge).
  const NAME_ALTS = String.raw`kairos|kai[\s-]*ros+|ky[\s-]*ros+|kyros|kiros|kyr[ou]s|karos|keros|cairo'?s?|chi[\s-]*ros|chiros`;
  const DEFAULT_WAKE_RE = new RegExp(String.raw`^\s*(?:(?:hey|ok|hi)[\s,!.?-]*(?:there[\s,!.?-]*)?)?(?:${NAME_ALTS})\b`, 'i');
  let WAKE_RE = DEFAULT_WAKE_RE;
  // One spelling as speech recognition may write it: its words, with or without spaces or
  // hyphens between them, an apostrophe straight or curly. The same rule as the brain's
  // (server/agentName.ts); test/name-cases.json holds both to it.
  // A spelling with no letter or digit is nothing anyone could say, and gives ''.
  const spokenPattern = (spelling) => (/[\p{L}\p{N}]/u.test(spelling) ? spelling.split(/[\s-]+/).filter(Boolean)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&').replace(/'/g, "['\u2019]")).join(String.raw`[\s-]*`) : '');

  function followName(ready) {
    const name = typeof ready.name === 'string' ? ready.name.replace(/\s+/g, ' ').trim().slice(0, 30) : '';
    const heardAs = Array.isArray(ready.heard_as) ? ready.heard_as.filter((x) => typeof x === 'string').slice(0, 12) : [];
    if (!spokenPattern(name) || name.toLowerCase() === DEFAULT_NAME.toLowerCase()) {
      S.name = DEFAULT_NAME;
      WAKE_RE = DEFAULT_WAKE_RE;
    } else {
      const alts = [name, ...heardAs].map(spokenPattern).filter(Boolean).sort((a, b) => b.length - a.length).join('|');
      S.name = name;
      WAKE_RE = new RegExp(String.raw`^\s*(?:(?:hey|ok|hi)[\s,!.?-]*(?:there[\s,!.?-]*)?)?(?:${alts})(?![\p{L}\p{N}])`, 'iu');
    }
    document.title = S.name;
    $('btn-call').textContent = `Call on ${S.name}`;
  }
  const CUE_LABELS = { listening: 'Listening', thinking: 'Thinking…', hand: 'I have a thought', speaking: 'Speaking' };
  const SESSION_LABELS = { stopped: 'Not started', connecting: 'Connecting…', running: 'Connected',
    reconnecting: 'Reconnecting…' };

  // ── Options from the address bar ───────────────────────────────────────
  const params = new URLSearchParams(location.search);
  const flag = (name) => ['1', 'true', 'yes', 'on'].includes((params.get(name) || '').toLowerCase());
  const number = (name) => {
    const raw = params.get(name);
    return raw !== null && raw.trim() !== '' && Number.isFinite(Number(raw)) ? Number(raw) : undefined;
  };
  const WS_URL = params.get('ws') || `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/audio`;
  // The brain's token, if it has one (KAIROS_TOKEN): `token=...` in this page's address. It goes
  // into the address the page connects to and is left out of what the page shows.
  const TOKEN = params.get('token') || '';
  const CONNECT_URL = (() => {
    if (!TOKEN) return WS_URL;
    try {
      const u = new URL(WS_URL);
      if (!u.searchParams.has('token')) u.searchParams.set('token', TOKEN);
      return u.toString();
    } catch {
      return WS_URL;
    }
  })();
  const TOKEN_HINT = TOKEN ? "Check the token in this page's address."
    : "If the brain has a token, add token=… to this page's address.";
  const RECORD = flag('record');
  const LANGUAGE = params.get('lang') || params.get('language') || '';
  const VOICE_MODE = params.get('voice') === 'browser' ? 'browser' : 'auto';
  const noticeParam = params.get('notice');
  const NOTICE = noticeParam === null || noticeParam === '1' ? DEFAULT_NOTICE : noticeParam === '0' ? '' : noticeParam;

  function conditionSettings() {
    const s = {};
    if (params.get('label')) s.label = params.get('label').slice(0, 40);
    if (flag('nod')) s.acknowledge = true;
    const disclosure = params.get('disclosure') || params.get('disclosure_policy');
    if (disclosure === 'nonverbal' || disclosure === 'off') s.disclosure_policy = disclosure;
    if (flag('timing_gate')) s.timing_gate = true;
    if (number('min_gap') !== undefined) s.min_gap_s = number('min_gap');
    if (number('threshold') !== undefined) s.raise_threshold = number('threshold');
    if (LANGUAGE) s.language = LANGUAGE;
    if (flag('balance')) s.balance = true;
    if (flag('friction') || flag('friction_moves')) s.friction_moves = true;
    return s;
  }

  // ── State ───────────────────────────────────────────────────────────────
  const S = {
    ws: null, wanted: false, reached: false, session: 'stopped', brainState: null,
    hand: false, hook: '', answering: false, answerUntil: 0, cue: 'listening',
    talking: false, muted: false, mic: null, micError: '', level: 0,
    recording: false, run: null, announced: new Set(),
    epoch: 0, queue: [], speaking: null, awaiting: null, receiving: null, playing: null, cancelSpeech: null,
    voice: 'browser', conditionAck: null, injectAllowed: true, audioSeen: false, silentLines: 0,
    sent: { frames: 0, bytes: 0, silent: 0 }, history: [], spoken: [], name: DEFAULT_NAME,
    /** Whether a line opens with the participant's name: an answer is then on its way. */
    opensWithName: (text) => WAKE_RE.test(String(text || '')),
  };
  window.kairosBody = S; // for tests and the curious

  const $ = (id) => document.getElementById(id);
  const audioEl = new Audio();
  audioEl.preload = 'auto';
  let audioCtx = null;

  // ── Talking to the brain ──────────────────────────────────────────────
  function send(msg) {
    if (!S.ws || S.ws.readyState !== WebSocket.OPEN) return false;
    S.ws.send(JSON.stringify(msg));
    return true;
  }

  function condition() {
    return {
      type: 'condition', body: 'browser', voice: S.voice,
      body_description: 'you hear and speak through a web page on a phone or laptop in the room: '
        + 'its microphone and its speaker',
      ...conditionSettings(),
    };
  }

  function remember(entry) {
    S.history.push(entry);
    if (S.history.length > 500) S.history.splice(0, S.history.length - 500);
  }

  function setSession(state) {
    S.session = state;
    remember(['session', state]);
  }

  function connect() {
    setSession(S.reached ? 'reconnecting' : 'connecting');
    let ws;
    try {
      ws = new WebSocket(CONNECT_URL);
    } catch (err) {
      note(`Can't open ${WS_URL}: ${err.message || err}`, true);
      retry();
      return;
    }
    ws.binaryType = 'arraybuffer';
    S.ws = ws;
    ws.onopen = () => {
      if (S.ws !== ws) return;
      const start = { type: 'start', sample_rate: MIC_RATE, client: 'browser', eval: RECORD };
      if (RECORD && S.run) start.eval_run = S.run;
      send(start);
      send(condition());
      S.reached = true;
    };
    ws.onmessage = (event) => {
      if (S.ws !== ws) return; // a session we've left
      if (typeof event.data !== 'string') {
        onAudio(event.data);
        return;
      }
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      onMessage(msg);
    };
    ws.onclose = () => {
      if (S.ws !== ws) return;
      S.ws = null;
      S.hand = S.answering = false;
      stopTalking();
      if (S.wanted) {
        note(S.reached ? 'Lost the brain; reconnecting…' : `Can't reach the brain at ${WS_URL}; is it running? ${TOKEN_HINT}`, true);
        retry();
      } else {
        setSession('stopped');
      }
      render();
    };
  }

  function retry() {
    setSession(S.reached ? 'reconnecting' : 'connecting');
    setTimeout(() => { if (S.wanted && !S.ws) connect(); }, RECONNECT_MS);
  }

  async function startSession() {
    if (S.wanted) return;
    unlockAudio(); // inside the tap, so phones let the page make sound later
    S.wanted = true;
    S.reached = false;
    S.run = null;
    S.recording = false;
    note('');
    connect();
    render();
    const ok = await startMic();
    if (!ok) note(`${S.micError} You can still type lines and use the buttons.`, true);
    render();
  }

  function endSession() {
    if (!S.wanted) return;
    S.wanted = false;
    const ws = S.ws;
    S.ws = null;
    if (ws && ws.readyState === WebSocket.OPEN && S.recording) {
      if (S.playing) reportPlayback('stopped', ws);
      ws.send(JSON.stringify({ type: 'end_eval' }));
    }
    if (ws) ws.close();
    S.hand = S.answering = false;
    stopTalking();
    S.recording = false;
    setSession('stopped');
    addEvent('session ended');
    render();
  }

  function onMessage(msg) {
    switch (msg.type) {
      case 'ready':
        setSession('running');
        addEvent('session started');
        followName(msg);
        break;
      case 'eval_status':
        onEvalStatus(msg);
        break;
      case 'condition_ack':
        S.conditionAck = msg.settings || {};
        $('footer').textContent = `Condition: ${describe(S.conditionAck)}`;
        break;
      case 'utterance':
        addLine(msg.speaker || 'Someone', msg.text || '');
        if (S.opensWithName(msg.text)) expectAnswer();
        break;
      case 'state':
        onState(msg.state);
        break;
      case 'thread':
        S.hook = msg.hook || msg.preview || '';
        addEvent(`${S.name} raises its hand${S.hook ? `: ${S.hook}` : ''}`);
        break;
      case 'hand_raised_reminder':
        if (S.cue === 'hand') flash('remind', 1300);
        break;
      case 'hand_raised_dropped':
        addEvent(`${S.name} lowers its hand`);
        break;
      case 'acknowledge':
        flash('nod', 950);
        addEvent(`${S.name} nods${msg.reason ? `: ${msg.reason}` : ''}`);
        break;
      case 'gate':
        addEvent(`the ${msg.rule || '?'} rule kept ${S.name}'s hand down`);
        break;
      case 'agent_utterance':
        onLine(msg);
        break;
      case 'speech_start':
        onSpeechStart();
        break;
      case 'speech_end':
        onSpeechEnd();
        break;
      case 'session_reset':
        S.hand = S.answering = false;
        stopTalking();
        break;
      case 'error':
        onError(String(msg.message || 'error'));
        break;
      default:
        break;
    }
    render();
  }

  function onError(message) {
    if (/_inject_utterance disabled/.test(message)) {
      S.injectAllowed = false;
      note('Typing lines needs KAIROS_ALLOW_INJECT=1 on the brain.', true);
    } else {
      note(`Brain: ${message}`, true);
    }
  }

  function onEvalStatus(msg) {
    const on = Boolean(msg.on);
    if (on !== S.recording) addEvent(on ? 'recording the transcript (no audio)' : 'not recording');
    S.recording = on;
    S.run = msg.run || S.run;
    const run = String(S.run || '');
    if (on && NOTICE && !S.announced.has(run)) {
      S.announced.add(run); // once per recorded run
      S.queue.push({ text: NOTICE, lineId: null, mode: 'tts', chunks: [], complete: true });
      pump();
    }
  }

  // ── Cues (the same rules as the bridge) ───────────────────────────────
  function onState(state) {
    S.brainState = state;
    remember(['state', state]);
    if (state === 'hand_raised') S.hand = true;
    else if (state === 'thinking') startAnswer();
    else if (state === 'listening' || state === 'idle') S.hand = S.answering = false;
  }

  function expectAnswer() {
    S.answerUntil = performance.now() + ANSWER_WINDOW_MS;
    if (S.brainState === 'thinking') startAnswer();
  }

  function startAnswer() {
    if (performance.now() >= S.answerUntil) return;
    S.answering = true;
    S.hand = false; // called on: the hand comes down while it works
    S.answerUntil = 0;
  }

  function currentCue() {
    if (S.talking) return 'speaking';
    // A line from the brain is here but its sound isn't yet (the MP3 is still coming): still working.
    if (S.queue.some((item) => item.lineId !== null && item.lineId !== undefined)) return 'thinking';
    return S.hand ? 'hand' : S.answering ? 'thinking' : 'listening';
  }

  function flash(cls, ms) {
    const face = $('face');
    face.classList.remove(cls);
    void face.getBoundingClientRect(); // restart the animation
    face.classList.add(cls);
    setTimeout(() => face.classList.remove(cls), ms);
  }

  // ── Speech ────────────────────────────────────────────────────────────
  function cleanForSpeech(text) {
    return text.replace(/<<q\b[^>]*>>|<<\/q>>/gi, '').replace(/[*`]/g, '').replace(/&/g, ' and ')
      .replace(/[<>]/g, ' ').split(/\s+/).filter(Boolean).join(' ');
  }

  function onLine(msg) {
    const text = cleanForSpeech(msg.text || '');
    const filler = Boolean(msg.filler);
    S.hand = false;
    addLine(S.name, text, filler ? 'filler' : msg.repeat ? 'again' : '', true);
    showCaption(text, filler);
    if (!text) {
      if (!filler) S.answering = false;
      return;
    }
    // Wait briefly for the brain's MP3, unless it has shown it sends none (no voice key).
    const wait = VOICE_MODE !== 'browser' && (S.audioSeen || S.silentLines === 0);
    const item = { text, lineId: msg.line_id ?? null, mode: wait ? 'pending' : 'tts', chunks: [], complete: false,
      endsAnswer: !filler }; // the thinking cue stays up until the answer starts playing
    S.queue.push(item);
    if (item.mode === 'pending') {
      S.awaiting = item;
      item.timer = setTimeout(() => {
        if (item.mode !== 'pending') return;
        item.mode = 'tts';
        S.silentLines += 1;
        if (S.awaiting === item) S.awaiting = null;
        pump();
      }, AUDIO_WAIT_MS);
    }
    pump();
  }

  function onSpeechStart() {
    S.audioSeen = true;
    const item = S.awaiting;
    S.awaiting = null;
    if (item && item.mode === 'pending') {
      clearTimeout(item.timer);
      item.mode = 'audio';
      S.receiving = item;
    } else {
      S.receiving = { discard: true }; // audio we won't play (voice=browser, or the line was cut off)
    }
  }

  function onAudio(buffer) {
    if (S.receiving && !S.receiving.discard) S.receiving.chunks.push(buffer);
  }

  function onSpeechEnd() {
    const item = S.receiving;
    S.receiving = null;
    if (item && !item.discard) {
      item.complete = true;
      pump();
    }
  }

  async function pump() {
    if (S.speaking) return;
    const item = S.queue[0];
    if (!item || item.mode === 'pending' || (item.mode === 'audio' && !item.complete)) return;
    S.queue.shift();
    S.speaking = item;
    if (item.endsAnswer) S.answering = false;
    const epoch = S.epoch;
    setTalking(true);
    try {
      let played = false;
      if (item.mode === 'audio' && item.chunks.length) played = await playMp3(item, epoch);
      if (!played && epoch === S.epoch) await speakText(item, epoch);
    } catch (err) {
      note(`Couldn't say a line: ${err.message || err}`, true);
    }
    if (S.speaking === item) S.speaking = null;
    if (epoch !== S.epoch) return; // cut off; stopTalking() reported it
    if (S.playing) reportPlayback('end');
    if (!S.queue.length) {
      await sleep(MIC_GAP_MS);
      if (epoch === S.epoch && !S.queue.length && !S.speaking) setTalking(false);
    }
    pump();
  }

  function lineStarted(item, voice) {
    if (item.started) return;
    item.started = true;
    if (item.lineId === null || item.lineId === undefined) return; // our own notice, not a brain line
    S.playing = { lineId: item.lineId, voice };
    reportPlayback('start');
  }

  function reportPlayback(state, ws) {
    if (!S.playing) return;
    const { lineId, voice } = S.playing;
    if (state !== 'start') S.playing = null;
    const msg = { type: 'playback', state, line_id: lineId, voice, client_t: Date.now() };
    if (ws) ws.send(JSON.stringify(msg));
    else send(msg);
  }

  function splitSentences(text) {
    // Some browsers stop long utterances after about 15 s, so speak a sentence at a time.
    const parts = text.match(/[^.!?…]+[.!?…]+["')\]]*\s*|[^.!?…]+$/g) || [text];
    return parts.map((p) => p.trim()).filter(Boolean);
  }

  function estimateMs(text) {
    return (text.split(/\s+/).length / 2.6) * 1000;
  }

  function pickVoice() {
    if (!LANGUAGE || !window.speechSynthesis) return null;
    const want = LANGUAGE.toLowerCase();
    const voices = speechSynthesis.getVoices();
    return voices.find((v) => v.lang.toLowerCase() === want)
      || voices.find((v) => v.lang.toLowerCase().startsWith(want.split('-')[0])) || null;
  }

  function speakText(item, epoch) {
    S.spoken.push(item.text);
    return new Promise((resolve) => {
      const synth = window.speechSynthesis;
      let done = false;
      let watchdog = null;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(watchdog);
        if (S.cancelSpeech === cancel) S.cancelSpeech = null;
        resolve();
      };
      const cancel = () => {
        try { if (synth) synth.cancel(); } catch { /* nothing to cancel */ }
        finish();
      };
      S.cancelSpeech = cancel;
      watchdog = setTimeout(finish, estimateMs(item.text) * 2 + 5000);
      if (!synth || typeof SpeechSynthesisUtterance === 'undefined') {
        note(`This browser has no text-to-speech; ${S.name}'s lines are shown instead.`, true);
        lineStarted(item, 'browser');
        clearTimeout(watchdog);
        watchdog = setTimeout(finish, estimateMs(item.text));
        return;
      }
      const parts = splitSentences(item.text);
      const voice = pickVoice();
      let i = 0;
      const next = () => {
        if (done) return;
        if (epoch !== S.epoch || i >= parts.length) {
          finish();
          return;
        }
        const u = new SpeechSynthesisUtterance(parts[i++]);
        if (LANGUAGE) u.lang = LANGUAGE;
        if (voice) u.voice = voice;
        u.onstart = () => lineStarted(item, 'browser');
        u.onend = () => { lineStarted(item, 'browser'); next(); };
        u.onerror = () => next();
        synth.speak(u);
      };
      next();
    });
  }

  function playMp3(item, epoch) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(new Blob(item.chunks, { type: 'audio/mpeg' }));
      let done = false;
      let watchdog = null;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(watchdog);
        audioEl.onplaying = audioEl.onended = audioEl.onerror = null;
        URL.revokeObjectURL(url);
        if (S.cancelSpeech === cancel) S.cancelSpeech = null;
        resolve(ok);
      };
      const cancel = () => { audioEl.pause(); finish(true); };
      S.cancelSpeech = cancel;
      watchdog = setTimeout(() => finish(true), 180000);
      audioEl.onplaying = () => {
        lineStarted(item, 'elevenlabs');
        if (S.voice !== 'elevenlabs') {
          S.voice = 'elevenlabs'; // Kairos's own voice is playing: say so in the condition
          send(condition());
        }
      };
      audioEl.onended = () => finish(true);
      audioEl.onerror = () => finish(item.started === true);
      audioEl.src = url;
      audioEl.play().catch(() => finish(false));
      if (epoch !== S.epoch) cancel();
    });
  }

  function stopTalking() {
    S.epoch++;
    for (const item of S.queue) clearTimeout(item.timer);
    S.queue = [];
    S.awaiting = null;
    if (S.receiving) S.receiving = { discard: true };
    if (S.playing) reportPlayback('stopped');
    if (S.cancelSpeech) S.cancelSpeech();
    S.speaking = null;
    setTalking(false);
  }

  function setTalking(on) {
    S.talking = on;
    render();
  }

  function unlockAudio() {
    // Phones only let a page make sound after a tap; do everything that needs one here.
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      audioCtx.resume();
    } catch { audioCtx = null; }
    try {
      if (window.speechSynthesis && typeof SpeechSynthesisUtterance !== 'undefined') {
        const u = new SpeechSynthesisUtterance('');
        u.volume = 0;
        speechSynthesis.speak(u);
      }
    } catch { /* no speech synthesis */ }
    try {
      audioEl.src = silentWav();
      audioEl.play().then(() => audioEl.pause()).catch(() => {});
    } catch { /* no audio element playback */ }
  }

  function silentWav() {
    const samples = 800;
    const buf = new ArrayBuffer(44 + samples * 2);
    const v = new DataView(buf);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); v.setUint32(4, 36 + samples * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 8000, true);
    v.setUint32(28, 16000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data');
    v.setUint32(40, samples * 2, true);
    return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
  }

  // ── Microphone ────────────────────────────────────────────────────────
  async function startMic() {
    if (S.mic) return true;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      S.micError = window.isSecureContext
        ? 'This browser gives no access to the microphone.'
        : 'The microphone only works on a secure page (https, or localhost); see docs/browser-body.md.';
      return false;
    }
    if (!audioCtx || !audioCtx.audioWorklet) {
      S.micError = 'This browser has no AudioWorklet, which the microphone needs.';
      return false;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: false, autoGainControl: true },
      });
      await audioCtx.audioWorklet.addModule('pcm-worklet.js');
      const source = audioCtx.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(audioCtx, 'kairos-pcm',
        { processorOptions: { targetRate: MIC_RATE, frameMs: FRAME_MS } });
      node.port.onmessage = (event) => onPcm(event.data);
      const quiet = audioCtx.createGain(); // keeps the worklet running without playing the mic back
      quiet.gain.value = 0;
      source.connect(node);
      node.connect(quiet);
      quiet.connect(audioCtx.destination);
      if (audioCtx.state === 'suspended') await audioCtx.resume();
      S.mic = { stream, node, rate: audioCtx.sampleRate };
      S.micError = '';
      return true;
    } catch (err) {
      S.micError = `No microphone (${err.name || 'error'}: ${err.message || err}).`;
      return false;
    }
  }

  function onPcm({ pcm, level }) {
    S.level = level;
    $('mic-level').style.width = `${Math.min(100, Math.round(Math.sqrt(level) * 180))}%`;
    if (!S.ws || S.ws.readyState !== WebSocket.OPEN || S.session !== 'running' || S.muted) return;
    const frame = S.talking ? new ArrayBuffer(pcm.byteLength) : pcm; // silence while Kairos talks
    S.ws.send(frame);
    S.sent.frames += 1;
    S.sent.bytes += frame.byteLength;
    if (S.talking) S.sent.silent += 1;
  }

  // ── Controls ──────────────────────────────────────────────────────────
  function callOn() {
    addEvent(`calling on ${S.name}`);
    expectAnswer();
    send({ type: 'call_on' });
  }

  function dismiss() {
    addEvent(`dismissing ${S.name}`);
    S.hand = S.answering = false;
    stopTalking();
    send({ type: 'dismiss' });
  }

  function toggleMute() {
    S.muted = !S.muted;
    render();
  }

  const actions = {
    'btn-session': () => (S.wanted ? endSession() : startSession()),
    'btn-call': callOn,
    'btn-dismiss': dismiss,
    'btn-repeat': () => send({ type: 'repeat' }),
    'btn-stop': stopTalking,
    'btn-mute': toggleMute,
  };
  for (const [id, fn] of Object.entries(actions)) $(id).addEventListener('click', () => { fn(); render(); });

  $('type-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const raw = $('type-text').value.trim();
    if (!raw || !S.injectAllowed) return;
    let speaker = $('type-speaker').value.trim() || 'Student';
    let text = raw;
    const named = raw.match(/^([^:]{1,40}):\s*(.+)$/);
    if (named) {
      speaker = named[1].trim();
      text = named[2].trim();
    }
    if (send({ type: '_inject_utterance', text, speaker })) $('type-text').value = '';
  });

  document.addEventListener('keydown', (event) => {
    if (event.target instanceof HTMLInputElement || event.metaKey || event.ctrlKey || event.altKey) return;
    const key = { c: 'btn-call', d: 'btn-dismiss', r: 'btn-repeat', s: 'btn-stop', m: 'btn-mute' }[event.key];
    if (key && !$(key).disabled) $(key).click();
  });

  // ── Showing it ────────────────────────────────────────────────────────
  function note(text, warn = false) {
    $('note').textContent = text;
    $('note').className = warn ? 'note warn' : 'note';
  }

  function showCaption(text, filler) {
    $('caption').textContent = text;
    $('caption').className = filler ? 'caption filler' : 'caption';
  }

  function addLine(who, text, kind = '', own = false) {
    const li = document.createElement('li');
    if (own) li.className = 'kairos';
    const name = document.createElement('span');
    name.className = 'who';
    name.textContent = kind ? `${who} (${kind}): ` : `${who}: `;
    li.append(name, document.createTextNode(text));
    append(li);
  }

  function addEvent(text) {
    const li = document.createElement('li');
    li.className = 'event';
    li.textContent = text;
    append(li);
  }

  function append(li) {
    const list = $('transcript');
    list.append(li);
    while (list.children.length > 80) list.firstChild.remove();
    list.scrollTop = list.scrollHeight;
  }

  function describe(settings) {
    const parts = Object.entries(settings || {}).map(([k, v]) => `${k}=${v === true ? 'on' : v === false ? 'off' : v}`);
    return parts.join(', ') || 'defaults';
  }

  function render() {
    const running = S.session === 'running';
    const cue = currentCue();
    if (cue !== S.cue) {
      S.cue = cue;
      remember(['cue', cue]);
    }
    const face = $('face');
    for (const c of ['listening', 'thinking', 'hand', 'speaking']) face.classList.toggle(c, c === cue);
    face.classList.toggle('idle', !running);
    face.setAttribute('aria-label', `${S.name}: ${CUE_LABELS[cue]}`);
    $('cue-label').textContent = running ? CUE_LABELS[cue] : S.wanted ? SESSION_LABELS[S.session] : 'Press Start';
    if (cue === 'hand' && S.hook && !S.talking) showCaption(`(wants to raise: ${S.hook})`, true);

    const pill = $('session-pill');
    pill.textContent = SESSION_LABELS[S.session] || S.session;
    pill.className = running ? 'pill ok' : 'pill';
    $('rec-badge').hidden = !S.recording;
    const micPill = $('mic-pill');
    micPill.querySelector('.mic-label').textContent = !S.mic ? 'Mic off' : S.muted ? 'Mic muted' : 'Mic on';
    micPill.classList.toggle('muted', S.muted);

    const session = $('btn-session');
    session.textContent = S.wanted ? 'End session' : 'Start session';
    session.classList.toggle('running', S.wanted);
    for (const id of ['btn-call', 'btn-dismiss', 'btn-repeat', 'btn-stop', 'btn-mute']) $(id).disabled = !running;
    $('btn-call').classList.toggle('ready', S.hand);
    $('btn-mute').textContent = S.muted ? 'Unmute mic' : 'Mute mic';
    $('btn-mute').classList.toggle('on', S.muted);
    $('type-send').disabled = !running || !S.injectAllowed;
    $('type-form').classList.toggle('off', !S.injectAllowed);
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  if (window.speechSynthesis) speechSynthesis.getVoices(); // starts loading the voice list
  // This page's own brain can say what it is called before a session starts (it says so again in `ready`).
  if (!params.get('ws')) {
    fetch('/api/session', { headers: TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {} })
      .then((res) => (res.ok ? res.json() : null))
      .then((session) => {
        if (session && S.session === 'stopped') {
          followName(session);
          render();
        }
      })
      .catch(() => {});
  }
  render();
})();

const cameraPath = /^\/twindeck\/camera\/(camera\.[a-z0-9_]{1,128})\/(offer|poll|close)$/;
const viewerLeaseMs = 30000;
const iceCandidate = /^candidate:[\x20-\x7e]{1,500}$/;

export function cameraRequest(path, method) {
  if (method !== 'POST' || typeof path !== 'string') return null;
  const match = cameraPath.exec(path);
  return match && { entityId: match[1], action: match[2] };
}

export function validateCameraJob(body, action) {
  if (typeof body.sessionId !== 'string' || !/^[a-f0-9]{64}$/.test(body.sessionId) ||
      Object.keys(body).some(key => key !== 'sessionId' && !(action === 'offer' && key === 'offer') && !(action === 'poll' && key === 'candidates'))) {
    throw new Error('Invalid camera viewer.');
  }
  if (body.candidates !== undefined && (!Array.isArray(body.candidates) || body.candidates.length > 24 ||
      body.candidates.some(candidate => typeof candidate !== 'string' || !iceCandidate.test(candidate)))) {
    throw new Error('Invalid camera connection candidates.');
  }
  if (action !== 'offer') return;
  const sdp = body.offer;
  if (typeof sdp !== 'string' || sdp.length > 12000 || !sdp.startsWith('v=0\r\n') ||
      !/^m=video \d+ UDP\/TLS\/RTP\/SAVPF (?:\d+ ?)+\r?$/m.test(sdp) ||
      (sdp.match(/^m=/gm) || []).length !== 1 || !/^a=recvonly\r?$/m.test(sdp) ||
      /^a=(sendonly|sendrecv)\r?$/m.test(sdp)) throw new Error('Invalid camera offer.');
}

export class CameraViewers {
  constructor({ url, token, socketFactory }) {
    this.url = url;
    this.token = token;
    this.socketFactory = socketFactory;
    this.viewers = new Map();
  }

  close(sessionId) {
    const viewer = this.viewers.get(sessionId);
    if (!viewer) return { closed: true };
    this.viewers.delete(sessionId);
    clearTimeout(viewer.expiry);
    if (viewer.socket.readyState < 2) viewer.socket.close();
    return { closed: true };
  }

  closeAll() {
    for (const id of this.viewers.keys()) this.close(id);
  }

  sendCandidates(viewer) {
    if (!viewer.haSessionId || !viewer.answer || viewer.socket.readyState !== 1) return;
    for (const candidate of viewer.pendingCandidates) {
      viewer.socket.send(JSON.stringify({ id: ++viewer.sequence, type: 'camera/webrtc/candidate',
        entity_id: viewer.entityId, session_id: viewer.haSessionId, candidate: { candidate, sdpMLineIndex: 0 } }));
    }
    viewer.pendingCandidates.clear();
  }

  poll(sessionId, candidates = []) {
    const viewer = this.viewers.get(sessionId);
    if (!viewer) return { error: 'closed' };
    if (viewer.error) {
      this.close(sessionId);
      return { error: viewer.error };
    }
    for (const candidate of candidates) {
      if (viewer.browserCandidates.size >= 24 || viewer.browserCandidates.has(candidate)) continue;
      viewer.browserCandidates.add(candidate);
      viewer.pendingCandidates.add(candidate);
    }
    this.sendCandidates(viewer);
    clearTimeout(viewer.expiry);
    viewer.expiry = setTimeout(() => this.close(sessionId), viewerLeaseMs);
    return { answer: viewer.answer, candidates: [...viewer.candidates], trickle: true };
  }

  offer(sessionId, entityId, offer) {
    if (this.viewers.has(sessionId)) return this.poll(sessionId);
    if (this.viewers.size >= 3) return { error: 'busy' };
    // One Supervisor connection per viewer. Closing it unsubscribes the camera in Home Assistant.
    const socket = this.socketFactory(this.url);
    const viewer = { socket, entityId, answer: null, candidates: [], error: null, expiry: undefined,
      haSessionId: null, sequence: 2, browserCandidates: new Set(), pendingCandidates: new Set() };
    this.viewers.set(sessionId, viewer);
    socket.onclose = socket.onerror = () => { viewer.error ??= 'unavailable'; };
    socket.onmessage = ({ data }) => {
      try {
        const message = JSON.parse(String(data));
        switch (message.type) {
          case 'auth_required': socket.send(JSON.stringify({ type: 'auth', access_token: this.token })); break;
          case 'auth_ok': socket.send(JSON.stringify({ id: 1, type: 'camera/capabilities', entity_id: entityId })); break;
          case 'auth_invalid': viewer.error = 'unavailable'; break;
          case 'result': {
            if (message.id === 1) {
              const types = message.result?.frontend_stream_types;
              if (Array.isArray(types) && !types.includes('web_rtc')) viewer.error = 'unsupported';
              else socket.send(JSON.stringify({ id: 2, type: 'camera/webrtc/offer', entity_id: entityId, offer }));
            } else if (message.id === 2 && message.success === false) viewer.error = 'unavailable';
            break;
          }
          case 'event': {
            if (message.id !== 2) break;
            const event = message.event;
            if (event?.type === 'session' && typeof event.session_id === 'string' && /^[a-z0-9_-]{1,128}$/i.test(event.session_id)) {
              viewer.haSessionId = event.session_id;
            } else if (event?.type === 'answer' && typeof event.answer === 'string' && event.answer.length <= 16000 &&
                event.answer.startsWith('v=0\r\n')) viewer.answer = event.answer;
            else if (event?.type === 'candidate' && typeof event.candidate?.candidate === 'string') {
              const candidate = event.candidate.candidate;
              if (iceCandidate.test(candidate) && viewer.candidates.length < 32 && !viewer.candidates.includes(candidate)) {
                viewer.candidates.push(candidate);
              }
            } else if (event?.type === 'error') viewer.error = 'unavailable';
            this.sendCandidates(viewer);
            break;
          }
        }
      } catch { viewer.error = 'unavailable'; }
    };
    return this.poll(sessionId);
  }
}

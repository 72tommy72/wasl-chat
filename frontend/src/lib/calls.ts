'use client';

import { useSyncExternalStore } from 'react';
import { toast } from '@/components/ui';
import { ensureUser } from './chat';
import { getState } from './store';
import { uuid } from './uuid';

/**
 * One-to-one voice and video calls. The server only relays the negotiation (`call.invite`,
 * `call.signal`, `call.respond` and what comes back); audio and video go straight between the
 * two browsers over WebRTC.
 */
export type CallPhase = 'calling' | 'incoming' | 'connecting' | 'active';

export interface Call {
  id: string;
  conversationId: string;
  peerId: string;
  video: boolean;
  direction: 'in' | 'out';
  phase: CallPhase;
  startedAt?: number;
  muted: boolean;
  cameraOff: boolean;
  localStream?: MediaStream;
  remoteStream?: MediaStream;
}

type Send = (event: string, payload: object) => Promise<unknown>;

interface SessionDescription { type: 'offer' | 'answer'; sdp: string }
interface IceCandidate { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null }
interface Signal { callId: string; conversationId: string; from: string; description?: SessionDescription; candidate?: IceCandidate }
interface Incoming { callId: string; conversationId: string; from: string; video: boolean }
interface StateChange { callId: string; conversationId: string; from: string; action: string }

const RING_SECONDS = 45;

/** STUN only by default; set NEXT_PUBLIC_ICE_SERVERS to a JSON array to add TURN relays. */
function iceServers(): RTCIceServer[] {
  try {
    const custom = process.env.NEXT_PUBLIC_ICE_SERVERS;
    if (custom) return JSON.parse(custom) as RTCIceServer[];
  } catch {
    /* invalid JSON: use the default */
  }
  return [{ urls: 'stun:stun.l.google.com:19302' }];
}

// ─── State ───────────────────────────────────────────────────────────────────

let call: Call | null = null;
let send: Send = () => Promise.resolve(null);
let pc: RTCPeerConnection | null = null;
let queued: RTCIceCandidateInit[] = [];
let ringTimeout: ReturnType<typeof setTimeout> | undefined;
let lostTimer: ReturnType<typeof setTimeout> | undefined;
let ringTimer: ReturnType<typeof setInterval> | undefined;
let audio: AudioContext | undefined;
const listeners = new Set<() => void>();

function publish(next: Call | null): void {
  call = next;
  listeners.forEach((listener) => listener());
}

/** The current call; a function so control-flow narrowing never assumes it stayed the same across an await. */
const active = (): Call | null => call;

function update(patch: Partial<Call>): void {
  if (call) publish({ ...call, ...patch });
}

export function useCall(): Call | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => call,
    () => null,
  );
}

/** Called once by the realtime connection: how events are sent to the server. */
export function bindCalls(transport: Send): void {
  send = transport;
}

// ─── Ringing ─────────────────────────────────────────────────────────────────

function startRinging(incoming: boolean): void {
  stopRinging();
  try {
    audio ??= new AudioContext();
    const context = audio;
    const beep = () => {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.frequency.value = incoming ? 480 : 425;
      gain.gain.value = 0.04;
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start();
      oscillator.stop(context.currentTime + 0.4);
    };
    beep();
    ringTimer = setInterval(beep, 1800);
  } catch {
    /* no audio output, or not allowed before a tap: the screen still shows the call */
  }
}

function stopRinging(): void {
  clearInterval(ringTimer);
  ringTimer = undefined;
}

// ─── Plumbing ────────────────────────────────────────────────────────────────

/** Ends the call on this device. `note` is shown to the person. */
function finish(note?: string): void {
  clearTimeout(ringTimeout);
  clearTimeout(lostTimer);
  stopRinging();
  queued = [];
  const current = call;
  current?.localStream?.getTracks().forEach((track) => track.stop());
  if (pc) {
    pc.onicecandidate = null;
    pc.ontrack = null;
    pc.onconnectionstatechange = null;
    pc.close();
    pc = null;
  }
  publish(null);
  if (note) toast(note, 'info');
}

async function openMedia(video: boolean): Promise<MediaStream | null> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    toast('Calls need a secure (https) page and a browser with microphone access', 'error');
    return null;
  }
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: true, video: video ? { facingMode: 'user' } : false });
  } catch {
    toast(video ? 'Allow the camera and microphone to make video calls' : 'Allow the microphone to make calls', 'error');
    return null;
  }
}

function createConnection(callId: string, conversationId: string, stream: MediaStream): RTCPeerConnection {
  const connection = new RTCPeerConnection({ iceServers: iceServers() });
  stream.getTracks().forEach((track) => connection.addTrack(track, stream));
  const remote = new MediaStream();
  connection.ontrack = (event) => {
    event.streams[0]?.getTracks().forEach((track) => remote.addTrack(track));
    if (!event.streams[0]) remote.addTrack(event.track);
    update({ remoteStream: remote });
  };
  connection.onicecandidate = (event) => {
    if (!event.candidate) return;
    const { candidate, sdpMid, sdpMLineIndex } = event.candidate;
    void send('call.signal', {
      conversationId, callId,
      candidate: { candidate, ...(sdpMid ? { sdpMid } : {}), ...(typeof sdpMLineIndex === 'number' ? { sdpMLineIndex } : {}) },
    });
  };
  connection.onconnectionstatechange = () => {
    const state = connection.connectionState;
    if (state === 'connected') {
      clearTimeout(lostTimer);
      if (call?.phase !== 'active') update({ phase: 'active', startedAt: Date.now() });
    } else if (state === 'failed') {
      hangUp('The connection was lost');
    } else if (state === 'disconnected') {
      // Often recovers on its own (a network switch); give it a few seconds.
      clearTimeout(lostTimer);
      lostTimer = setTimeout(() => hangUp('The connection was lost'), 8000);
    }
  };
  return connection;
}

const respond = (action: string) =>
  call ? send('call.respond', { conversationId: call.conversationId, callId: call.id, action }) : Promise.resolve(null);

// ─── Actions ─────────────────────────────────────────────────────────────────

export async function startCall(conversationId: string, peerId: string, video: boolean): Promise<void> {
  if (call) return void toast('You are already in a call', 'info');
  const stream = await openMedia(video);
  if (!stream) return;
  if (active()) return stream.getTracks().forEach((track) => track.stop());
  const id = uuid();
  ensureUser(peerId);
  publish({ id, conversationId, peerId, video, direction: 'out', phase: 'calling', muted: false, cameraOff: false, localStream: stream });
  startRinging(false);
  const result = (await send('call.invite', { conversationId, callId: id, video })) as { delivered: boolean } | null;
  if (active()?.id !== id) return;
  if (!result) return finish('Couldn’t start the call');
  if (!result.delivered) return finish('They aren’t online right now');
  ringTimeout = setTimeout(() => {
    const now = active();
    if (now?.id !== id || now.phase !== 'calling') return;
    void respond('cancel');
    finish('No answer');
  }, RING_SECONDS * 1000);
}

export async function acceptCall(): Promise<void> {
  const current = call;
  if (!current || current.phase !== 'incoming') return;
  const stream = await openMedia(current.video);
  if (!stream) return void declineCall();
  if (active()?.id !== current.id) return stream.getTracks().forEach((track) => track.stop());
  clearTimeout(ringTimeout);
  stopRinging();
  // The connection exists before the answer goes out, so the caller's offer always finds it.
  pc = createConnection(current.id, current.conversationId, stream);
  publish({ ...current, phase: 'connecting', localStream: stream });
  void respond('accept');
}

export function declineCall(): void {
  if (!call) return;
  void respond('decline');
  finish();
}

/** Cancels a call that is still ringing, or hangs up. */
export function hangUp(note?: string): void {
  if (!call) return;
  void respond(call.phase === 'calling' || call.phase === 'incoming' ? 'cancel' : 'end');
  finish(note);
}

export function toggleMute(): void {
  if (!call?.localStream) return;
  const muted = !call.muted;
  call.localStream.getAudioTracks().forEach((track) => (track.enabled = !muted));
  update({ muted });
}

export function toggleCamera(): void {
  if (!call?.localStream) return;
  const cameraOff = !call.cameraOff;
  call.localStream.getVideoTracks().forEach((track) => (track.enabled = !cameraOff));
  update({ cameraOff });
}

/** Ends everything on this device without telling anyone (sign-out, lost session). */
export function dropCall(): void {
  if (call) finish();
}

// ─── Events from the server ──────────────────────────────────────────────────

export function onIncomingCall(p: Incoming): void {
  if (call) {
    // Already busy: tell the caller and ignore.
    void send('call.respond', { conversationId: p.conversationId, callId: p.callId, action: 'busy' });
    return;
  }
  ensureUser(p.from);
  publish({ id: p.callId, conversationId: p.conversationId, peerId: p.from, video: p.video, direction: 'in', phase: 'incoming', muted: false, cameraOff: false });
  startRinging(true);
  ringTimeout = setTimeout(() => {
    if (call?.id === p.callId && call.phase === 'incoming') finish('Missed call');
  }, RING_SECONDS * 1000);
}

export async function onCallState(p: StateChange): Promise<void> {
  if (!call || call.id !== p.callId) return;
  const name = getState().users[call.peerId]?.displayName ?? 'They';
  switch (p.action) {
    case 'accept': {
      if (call.direction !== 'out' || !call.localStream) return;
      clearTimeout(ringTimeout);
      stopRinging();
      update({ phase: 'connecting' });
      const { id, conversationId } = call;
      const connection = createConnection(id, conversationId, call.localStream);
      pc = connection;
      try {
        const offer = await connection.createOffer();
        await connection.setLocalDescription(offer);
        void send('call.signal', { conversationId, callId: id, description: { type: 'offer', sdp: offer.sdp ?? '' } });
      } catch {
        hangUp('Couldn’t start the call');
      }
      return;
    }
    case 'decline': return finish(`${name} declined the call`);
    case 'busy': return finish(`${name} is on another call`);
    case 'cancel': return finish('Missed call');
    case 'end': return finish('Call ended');
    case 'answered-elsewhere':
    case 'declined-elsewhere': return finish();
    default:
  }
}

export async function onCallSignal(p: Signal): Promise<void> {
  if (!call || call.id !== p.callId || !pc) return;
  const connection = pc;
  try {
    if (p.description) {
      await connection.setRemoteDescription(p.description);
      for (const candidate of queued) await connection.addIceCandidate(candidate).catch(() => undefined);
      queued = [];
      if (p.description.type === 'offer') {
        const answer = await connection.createAnswer();
        await connection.setLocalDescription(answer);
        void send('call.signal', { conversationId: p.conversationId, callId: p.callId, description: { type: 'answer', sdp: answer.sdp ?? '' } });
      }
    } else if (p.candidate) {
      const init: RTCIceCandidateInit = { candidate: p.candidate.candidate, sdpMid: p.candidate.sdpMid ?? null, sdpMLineIndex: p.candidate.sdpMLineIndex ?? null };
      if (connection.remoteDescription) await connection.addIceCandidate(init).catch(() => undefined);
      else queued.push(init);
    }
  } catch {
    hangUp('Couldn’t connect the call');
  }
}

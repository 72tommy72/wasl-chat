'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { acceptCall, declineCall, hangUp, toggleCamera, toggleMute, useCall, type Call } from '@/lib/calls';
import { useStore } from '@/lib/store';
import { Avatar, cx, Icon } from './ui';

function Stream({ stream, muted, className }: { stream?: MediaStream; muted?: boolean; className?: string }) {
  const element = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (element.current) element.current.srcObject = stream ?? null;
  }, [stream]);
  return <video ref={element} autoPlay playsInline muted={muted} className={className} />;
}

function Timer({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  return <>{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</>;
}

const round = 'rounded-full flex items-center justify-center active:scale-95 transition-transform';
const nameOf = (peer?: { displayName: string }) => peer?.displayName ?? 'Someone';

/** Light call surface: full screen on phones, a centered card on desktop. */
function Surface({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div role="dialog" aria-modal="true" aria-label={label} className="fixed inset-0 z-[100] bg-surface-container-lowest md:bg-inverse-surface/60 md:backdrop-blur-sm flex md:items-center md:justify-center">
      <div className="relative flex-1 md:flex-none w-full md:w-[380px] md:min-h-[560px] md:rounded-xl bg-surface-container-low flex flex-col justify-between p-space-xl overflow-hidden shadow-sm">
        <div aria-hidden="true" className="absolute -top-16 -right-16 w-48 h-48 rounded-full bg-primary-fixed/40 blur-2xl pointer-events-none" />
        {children}
      </div>
    </div>
  );
}

function Incoming({ call }: { call: Call }) {
  const peer = useStore((s) => s.users[call.peerId]);
  const name = nameOf(peer);
  const kind = call.video ? 'video' : 'voice';
  const decline = <button type="button" aria-label="Decline" onClick={declineCall} className={cx(round, 'bg-error text-on-error shadow-md')}><Icon name="call_end" fill className="text-[28px]" /></button>;
  const accept = <button type="button" aria-label="Accept" onClick={() => void acceptCall()} className={cx(round, 'bg-primary-container text-on-primary shadow-md')}><Icon name={call.video ? 'videocam' : 'call'} fill className="text-[28px]" /></button>;
  return (
    <>
      {/* Desktop: a compact ringing card. */}
      <div role="alertdialog" aria-label="Incoming call" className="hidden md:flex fixed z-[100] top-space-lg right-space-lg w-[min(92vw,420px)] rounded-xl bg-surface-container-lowest shadow-xl p-space-md items-center gap-space-md">
        <Avatar name={name} url={peer?.avatarUrl} size={48} />
        <div className="flex-1 min-w-0 flex flex-col">
          <span className="text-timestamp-xs text-primary-container uppercase tracking-wider">Incoming call</span>
          <span className="text-name-md text-on-surface truncate">{name} · Wasl {kind} call</span>
        </div>
        <button type="button" aria-label="Decline" onClick={declineCall} className={cx(round, 'w-11 h-11 rounded-xl bg-error text-on-error')}><Icon name="call_end" fill className="text-[22px]" /></button>
        <button type="button" aria-label="Accept" onClick={() => void acceptCall()} className={cx(round, 'w-11 h-11 rounded-xl bg-primary-container text-on-primary')}><Icon name={call.video ? 'videocam' : 'call'} fill className="text-[22px]" /></button>
      </div>
      <div className="md:hidden">
        <Surface label="Incoming call">
          <div className="relative flex justify-center pt-space-md">
            <span className="inline-flex items-center gap-space-xs px-space-md py-1.5 rounded-full bg-surface-container-lowest shadow-sm text-caption-sm-bold text-on-surface">
              <Icon name={call.video ? 'videocam' : 'call'} fill className="text-primary-container text-[18px]" />Wasl {kind} call
            </span>
          </div>
          <div className="relative flex flex-col items-center text-center gap-space-md my-auto">
            <div className="relative flex items-center justify-center">
              <span className="w-36 h-36 rounded-full bg-primary-fixed/50 animate-ping absolute" />
              <span className="relative rounded-full bg-primary-fixed p-1 shadow-md"><Avatar name={name} url={peer?.avatarUrl} size={120} /></span>
            </div>
            <div className="flex flex-col gap-space-xs">
              <h2 className="text-title-lg text-on-surface">{name}</h2>
              <p className="text-body-md text-on-surface-variant">Incoming call…</p>
            </div>
          </div>
          <div className="relative flex items-center justify-around px-space-lg pb-space-md">
            <div className="flex flex-col items-center gap-space-sm">{decline}<span className="text-caption-sm-bold text-on-surface-variant">Decline</span></div>
            <div className="flex flex-col items-center gap-space-sm">{accept}<span className="text-caption-sm-bold text-on-surface">Accept</span></div>
          </div>
        </Surface>
      </div>
    </>
  );
}

function Control({ label, icon, on, onClick, className }: { label: string; icon: string; on?: boolean; onClick: () => void; className?: string }) {
  return (
    <button type="button" aria-label={label} aria-pressed={on} onClick={onClick} className={cx(round, 'w-14 h-14 shadow-sm', on ? 'bg-primary-container text-on-primary' : 'bg-surface-container-lowest text-on-surface', className)}>
      <Icon name={icon} className="text-[24px]" />
    </button>
  );
}

function Voice({ call }: { call: Call }) {
  const peer = useStore((s) => s.users[call.peerId]);
  const name = nameOf(peer);
  const [speakerOff, setSpeakerOff] = useState(false);
  const pending = call.phase !== 'active';
  const label = (_icon: string, text: string, tone = 'text-on-surface-variant') => <span className={cx('text-timestamp-xs', tone)}>{text}</span>;
  return (
    <Surface label="Call">
      <Stream stream={call.remoteStream} muted={speakerOff} className="hidden" />
      <div className="relative flex justify-center pt-space-md">
        {pending ? (
          <span className="flex items-center gap-space-sm">
            <span className="inline-flex items-center gap-1.5 px-space-md py-1.5 rounded-full bg-primary-fixed text-on-primary-fixed text-caption-sm-bold">
              <span className="w-2 h-2 rounded-full bg-primary-container animate-pulse" />{call.phase === 'calling' ? 'Calling…' : 'Connecting…'}
            </span>
          </span>
        ) : (
          <span className="inline-flex items-center gap-space-xs px-space-md py-1.5 rounded-full bg-surface-container-lowest shadow-sm">
            <Icon name="lock" fill className="text-[16px] text-primary-container" /><span className="text-timestamp-xs text-on-surface-variant">End-to-end encrypted</span>
          </span>
        )}
      </div>
      <div className="relative flex flex-col items-center text-center gap-space-md my-auto">
        <span className="rounded-full bg-primary-fixed p-1 shadow-md"><Avatar name={name} url={peer?.avatarUrl} size={pending ? 104 : 136} /></span>
        <div className="flex flex-col gap-space-xs items-center">
          <h2 className="text-title-lg text-on-surface">{name}</h2>
          {pending ? <p aria-live="polite" className="text-body-md text-on-surface-variant">Wasl {call.video ? 'video' : 'voice'} call</p> : (
            <span aria-live="polite" className="inline-flex items-center gap-1.5 px-space-md py-1 rounded-full bg-primary-fixed/60 text-on-primary-fixed">
              <span className="w-2 h-2 rounded-full bg-primary-container" /><span className="text-caption-sm-bold tabular-nums">{call.startedAt ? <Timer since={call.startedAt} /> : ''}</span>
            </span>
          )}
        </div>
      </div>
      <div className="relative flex items-center justify-around px-space-sm pb-space-md">
        <div className="flex flex-col items-center gap-space-xs"><Control label={call.muted ? 'Unmute' : 'Mute'} icon={call.muted ? 'mic_off' : 'mic'} on={call.muted} onClick={toggleMute} />{label('', 'Mute')}</div>
        <div className="flex flex-col items-center gap-space-xs"><Control label={speakerOff ? 'Speaker on' : 'Speaker off'} icon={speakerOff ? 'volume_off' : 'volume_up'} on={speakerOff} onClick={() => setSpeakerOff((v) => !v)} />{label('', 'Speaker')}</div>
        <div className="flex flex-col items-center gap-space-xs">
          <button type="button" aria-label={call.phase === 'calling' ? 'Cancel call' : 'End call'} onClick={() => hangUp()} className={cx(round, 'w-14 h-14 bg-error text-on-error shadow-md')}><Icon name="call_end" fill className="text-[26px]" /></button>
          {label('', 'End', 'text-error')}
        </div>
      </div>
    </Surface>
  );
}

function Video({ call }: { call: Call }) {
  const peer = useStore((s) => s.users[call.peerId]);
  const name = nameOf(peer);
  const remote = !!call.remoteStream && call.phase === 'active';
  const bar = 'bg-inverse-surface/75 backdrop-blur-md';
  const toggle = 'w-12 h-12 rounded-full bg-surface-container-lowest/15 text-inverse-on-surface';
  return (
    <div role="dialog" aria-modal="true" aria-label="Video call" className="fixed inset-0 z-[100] bg-inverse-surface text-inverse-on-surface flex flex-col">
      <Stream stream={call.remoteStream} className={remote ? 'absolute inset-0 w-full h-full object-cover' : 'hidden'} />
      {!remote && <div className="absolute inset-0 flex items-center justify-center"><Avatar name={name} url={peer?.avatarUrl} size={120} /></div>}
      <div aria-hidden="true" className="absolute inset-0 bg-gradient-to-b from-inverse-surface/60 via-transparent to-inverse-surface/80 pointer-events-none" />
      <div className="relative z-10 flex items-center justify-between p-space-lg">
        <span className={cx('inline-flex items-center gap-space-sm px-space-md py-1.5 rounded-full', bar)}>
          <Avatar name={name} url={peer?.avatarUrl} size={28} />
          <span className="flex flex-col leading-tight">
            <span className="text-caption-sm-bold">{name}</span>
            <span aria-live="polite" className="text-timestamp-xs text-inverse-on-surface/70 flex items-center gap-1"><Icon name="lock" className="text-[12px]" />{call.phase === 'calling' ? 'Calling…' : call.phase === 'connecting' ? 'Connecting…' : call.startedAt ? <Timer since={call.startedAt} /> : ''}</span>
          </span>
        </span>
      </div>
      <div className="relative z-10 mt-auto flex flex-col gap-space-md p-space-lg">
        <div className="flex justify-end">
          <div className="w-24 h-36 md:w-[250px] md:h-[180px] rounded-xl overflow-hidden shadow-xl bg-surface-container relative">
            {call.localStream && !call.cameraOff
              ? <Stream stream={call.localStream} muted className="w-full h-full object-cover -scale-x-100" />
              : <div className="w-full h-full flex items-center justify-center bg-inverse-surface"><Icon name="videocam_off" className="text-[28px]" /></div>}
            <span className="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded bg-inverse-surface/70 text-timestamp-xs">You</span>
          </div>
        </div>
        <div className={cx('self-center flex items-center justify-around gap-space-sm rounded-xl p-space-sm shadow-lg w-full md:w-auto', bar)}>
          <button type="button" aria-label={call.muted ? 'Unmute' : 'Mute'} aria-pressed={call.muted} onClick={toggleMute} className={cx(round, toggle, call.muted && '!bg-inverse-on-surface !text-inverse-surface')}><Icon name={call.muted ? 'mic_off' : 'mic'} className="text-[22px]" /></button>
          <button type="button" aria-label={call.cameraOff ? 'Turn camera on' : 'Turn camera off'} aria-pressed={call.cameraOff} onClick={toggleCamera} className={cx(round, toggle, call.cameraOff && '!bg-inverse-on-surface !text-inverse-surface')}><Icon name={call.cameraOff ? 'videocam_off' : 'videocam'} className="text-[22px]" /></button>
          <button type="button" aria-label={call.phase === 'calling' ? 'Cancel call' : 'End call'} onClick={() => hangUp()} className={cx(round, 'h-12 md:px-space-lg md:rounded-xl w-12 md:w-auto gap-space-sm bg-error text-on-error shadow-md text-name-md')}><Icon name="call_end" fill className="text-[24px]" /><span className="hidden md:inline">End Call</span></button>
        </div>
      </div>
    </div>
  );
}

function Active({ call }: { call: Call }) {
  return call.video ? <Video call={call} /> : <Voice call={call} />;
}

/** Ringing card and call screen; mounted once in the app shell. */
export function CallOverlay() {
  const call = useCall();
  const [host, setHost] = useState<HTMLElement | null>(null);
  useEffect(() => setHost(document.body), []);
  if (!call || !host) return null;
  return createPortal(call.phase === 'incoming' ? <Incoming call={call} /> : <Active call={call} />, host);
}

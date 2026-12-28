import Link from 'next/link';
import { Icon } from '@/components/ui';

export default function NoConversation() {
  return (
    <div className="flex-1 flex flex-col items-center justify-center bg-surface-bright text-center p-space-xl">
      <div className="relative mb-space-lg">
        <div className="w-24 h-24 rounded-3xl bg-primary-fixed/60 flex items-center justify-center text-primary shadow-sm"><Icon name="forum" fill className="text-[48px]" /></div>
        <span className="absolute -bottom-3 left-1/2 -translate-x-1/2 flex items-center gap-1 px-space-sm py-1 rounded-full bg-surface-container-lowest shadow-sm text-timestamp-xs whitespace-nowrap"><Icon name="bolt" fill className="text-[14px] text-online" />Instant messaging</span>
      </div>
      <h2 className="text-title-lg mt-space-md mb-space-sm">Pick a conversation</h2>
      <p className="text-body-md text-on-surface-variant max-w-xs mb-space-lg">Select a chat from the left sidebar to start messaging, view shared media, or catch up on threads.</p>
      <div className="flex gap-space-md">
        <Link href="/new" className="h-12 px-space-lg rounded-xl bg-primary text-on-primary text-name-md flex items-center gap-space-sm shadow-sm"><Icon name="add_circle" className="text-[20px]" />New chat</Link>
        <Link href="/new/group" className="h-12 px-space-lg rounded-xl bg-surface-container-lowest text-primary text-name-md flex items-center gap-space-sm shadow-sm"><Icon name="group_add" className="text-[20px]" />Create group</Link>
      </div>
    </div>
  );
}

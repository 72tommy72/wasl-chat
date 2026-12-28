import Link from 'next/link';

const SHORTCUTS = [
  { href: '/conversations', icon: 'inbox', title: 'Primary Inbox', text: 'Return to active direct threads' },
  { href: '/new', icon: 'contacts', title: 'Directory', text: 'Find people to chat with' },
  { href: '/settings', icon: 'settings', title: 'Settings', text: 'Your account and devices' },
];

export default function NotFound() {
  return (
    <main className="relative min-h-dvh overflow-hidden bg-surface flex flex-col items-center justify-center p-space-xl text-center">
      <div aria-hidden="true" className="absolute -top-32 -left-32 w-96 h-96 rounded-full bg-primary-fixed/25 blur-3xl pointer-events-none" />
      <div aria-hidden="true" className="absolute -bottom-32 -right-32 w-96 h-96 rounded-full bg-surface-container-high/40 blur-3xl pointer-events-none" />
      <section className="relative z-10 w-full max-w-2xl flex flex-col items-center">
        <div className="relative mb-space-lg">
          <div className="w-24 h-24 rounded-3xl bg-surface-container flex items-center justify-center text-primary shadow-md"><span aria-hidden="true" className="msym icon-fill text-[52px]">explore</span></div>
          <span className="absolute -bottom-2 -right-2 px-space-sm py-0.5 rounded-full bg-primary text-on-primary text-caption-sm-bold shadow-sm">404</span>
        </div>
        <span className="inline-flex items-center gap-space-xs px-space-md py-1 rounded-full bg-surface-container-high text-primary text-caption-sm-bold mb-space-md"><span aria-hidden="true" className="msym text-[16px]">link_off</span>Unresolved Chat Address</span>
        <h1 className="text-title-lg tracking-tight mb-space-sm">Page not found</h1>
        <p className="text-body-md text-on-surface-variant max-w-lg mb-space-xl">The conversation, message, or page you’re looking for doesn’t exist, has been deleted, or the link may have expired.</p>
        <Link href="/conversations" className="h-12 px-space-xl rounded-xl bg-primary-container hover:bg-primary text-on-primary text-name-md inline-flex items-center justify-center gap-space-xs shadow-md transition-all active:scale-[0.98] mb-space-xl"><span aria-hidden="true" className="msym text-[20px]">chat</span>Back to chats</Link>
        <div className="w-full grid grid-cols-1 sm:grid-cols-3 gap-space-md text-left">
          {SHORTCUTS.map((s) => (
            <Link key={s.href} href={s.href} className="group p-space-md rounded-xl bg-surface-container-low hover:bg-surface-container transition-all flex flex-col justify-between shadow-sm">
              <span className="w-9 h-9 rounded-lg bg-surface-container flex items-center justify-center text-primary mb-space-md"><span aria-hidden="true" className="msym text-[20px]">{s.icon}</span></span>
              <span><span className="block text-caption-sm-bold mb-0.5">{s.title}</span><span className="block text-timestamp-xs text-on-surface-variant">{s.text}</span></span>
            </Link>
          ))}
        </div>
      </section>
    </main>
  );
}

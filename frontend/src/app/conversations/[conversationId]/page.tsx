'use client';

import { useParams } from 'next/navigation';
import { Suspense } from 'react';
import { ConversationView } from '@/components/chat/view';
import { Loading } from '@/components/ui';

export default function ConversationPage() {
  const { conversationId } = useParams<{ conversationId: string }>();
  return (
    <Suspense fallback={<Loading className="flex-1" />}>
      <ConversationView key={conversationId} conversationId={conversationId} />
    </Suspense>
  );
}

-- A thread reply can also be shown in the main conversation ("Also send to the chat").
ALTER TABLE "messages" ADD COLUMN "also_in_channel" BOOLEAN NOT NULL DEFAULT false;

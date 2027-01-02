# Conversation wikis on mobile

Use **+ → Open wiki** to view the execution device's default wiki, a previously attached wiki, or a different wiki on a paired device. Opening a wiki for reference does not change the agent's destination. On a phone, return to chat with Back. With at least 658 logical pixels available, chat and wiki share the screen. Drag the divider to resize them.

Tap a tiddler link in a rendered reply to open that tiddler in the wiki that rendered it. This can be a different device from the one running the conversation. If you are already viewing that wiki, the link navigates the existing page.

Opening Chat uses an explicit conversation link first, then the device's configured default, then the most recent conversation. A new conversation is created only when the list is empty or you press **New conversation**.

Remote tool calls appear in the same cards and work groups as local calls. When a reply becomes visible the phone fetches a first page from the device that produced it. Expand the group and scroll to continue. The original device must be reachable; neither the tool output nor its paging cursors are written into the phone's transcript.

**Attach wiki** and **Attach folder** save references to conversation metadata. **Set as default** also changes the conversation's preferred location. **Follow execution device** clears the override, not the attachment. Removing a reference never deletes a folder or a wiki. A reference identifies a device and a location, not a copy of its content. Android folder URIs are local to the phone.

The default phone wiki follows the mobile workspace setting. If no default has been configured, the first folder wiki is used. A missing selection is not silently replaced. Desktop and CLI defaults are resolved by the respective host. A paired desktop can introduce another node; pair that node too before opening its wiki.

Local pages use the existing mobile Wiki viewer. Remote pages load the host's native TiddlyWiki HTML and use its TiddlyWeb adaptor over the paired connection. Edits go to that host; this is not an offline Git checkout. If an initial load fails, reconnect and retry. Assistant prose uses the bound wiki's native WikiText renderer, with plain text retained when the renderer is unavailable.

function openRelatedConversation(title: string): void {
  const conversationId = $tw.wiki.getTiddler(title)?.getFieldList('memeloop-relatedChats')[0];
  if (conversationId) window.location.href = `tidgi://agent?conversationId=${encodeURIComponent(conversationId)}`;
}

exports.startup = () => {
  $tw.rootWidget.addEventListener('tm-tidgi-open-related-conversation', (event: { param?: string; tiddlerTitle?: string }) => {
    const title = event.param ?? event.tiddlerTitle;
    if (title) openRelatedConversation(title);
    return false;
  });
};
exports.name = 'tidgi-open-related-conversation';
exports.platforms = ['browser'];
exports.after = ['startup'];
exports.synchronous = true;

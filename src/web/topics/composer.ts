import { byId as $, newId } from '../shared/dom.ts';
import { request, errorMessage } from '../shared/http.ts';

/** @spec A failed submission keeps its original message ID; editing the text starts a new submission. */
export function mountComposer(topicId: string, onAccepted: () => Promise<void>, signal: AbortSignal, endpoint = "/messages", mentionUid?: () => string | undefined) {
  let sending = false;
  let draft: { id: string; topicId: string; text: string; mentionUid?: string } | null = null;
  $<HTMLFormElement>('composer').addEventListener('submit', async (event) => {
    event.preventDefault();
    const text = $<HTMLTextAreaElement>('input').value.trim();
    if (!topicId || !text || sending) return;
    sending = true; $<HTMLButtonElement>('send').disabled = true; $<HTMLTextAreaElement>('input').disabled = true;
    $('notice').className = ''; $('notice').textContent = '正在理解你的请求…';
    try {
      const recipient = mentionUid?.();
      if (!draft || draft.text !== text || draft.mentionUid !== recipient) {
        draft = { id: newId(), topicId, text, mentionUid: recipient };
      }
      await request(endpoint, { method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify(endpoint === "/gate/messages" ? { id: draft.id, text: draft.text, mentionUid: recipient } : draft) });
      if (signal.aborted) return;
      if (endpoint !== "/gate/messages") { location.assign("/gate"); return; }
      draft = null;
      const input = $<HTMLTextAreaElement>('input');
      input.value = '';
      input.dispatchEvent(new Event('input'));
      $('notice').textContent = '已接收，后续进展会显示在这里。';
      await onAccepted(); if (!signal.aborted) $('messages').scrollTop = $('messages').scrollHeight;
    } catch (error) { if (signal.aborted) return; $('notice').className = 'error'; $('notice').textContent = errorMessage(error) + ' 原消息编号会保留，避免重复交办。'; }
    finally { sending = false; if (signal.aborted) return; $<HTMLButtonElement>('send').disabled = false; $<HTMLTextAreaElement>('input').disabled = false; $<HTMLTextAreaElement>('input').focus(); }
  }, { signal });
  $<HTMLTextAreaElement>('input').addEventListener('keydown', (event) => {
    if (!event.defaultPrevented && event.keyCode !== 229 && event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); $<HTMLFormElement>('composer').requestSubmit(); }
  }, { signal });
}

import type {HistoryReadAPI} from '../harness-history/types.ts';

/** Mounted by the existing manager at /api. No listener, policy or native side effects. */
export async function historyReadRequest(url:URL,api:HistoryReadAPI) {
  const q=url.searchParams,ref={namespace:q.get('namespace')||'',id:q.get('id')||''};
  const limit=q.has('limit')?Number(q.get('limit')):50;
  const before=q.get('before')||undefined,after=q.get('after')||undefined;
  const version=q.has('version')?Number(q.get('version')):undefined;
  switch(url.pathname.replace(/^\/api/,'')) {
    case '/history/v1/conversations': return api.listConversationsPage(q.get('projectId')||'',{after,limit});
    case '/history/v1/messages': return api.listMessages(ref,{limit,before});
    case '/history/v1/message': return api.getMessage(ref,version);
    case '/history/v1/sources': return api.getSourcesPage({...ref,version:version??1},{after,limit});
    case '/history/v1/replies': return api.getReplyLinksPage({...ref,version:version??1},{after,limit});
    case '/history/v1/observations':
      return api.getConversationObservations({namespace:q.get('conversationNamespace')||'',id:q.get('conversationId')||''},{limit,before});
    default: throw Object.assign(Error('Unknown history endpoint'),{status:404});
  }
}

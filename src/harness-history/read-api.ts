import {HistoryRepository, fail} from './repository.ts';
import type {HistoryReadAPI, Ref} from './types.ts';

/** Pure API adapter. Host server supplies authorization; no Express/server/config imports. */
export function createHistoryReadAPI(repo:HistoryRepository,authorizeProject:(projectId:string)=>boolean|Promise<boolean>):HistoryReadAPI {
  const project=async(id:string)=>{if(!await authorizeProject(id))fail('History object not found',404);};
  const conversation=async(ref:Ref)=>{for(const id of repo.conversationProjects(ref))if(await authorizeProject(id))return;fail('History object not found',404);};
  const message=async(ref:Ref,version?:number)=>conversation(repo.getMessage(ref,version).conversation);
  return {
    async listConversations(projectId){await project(projectId);return repo.listConversations(projectId);},
    async listMessages(ref,options){await conversation(ref);return repo.listMessages(ref,options);},
    async getMessage(ref,version){await message(ref,version);return repo.getMessage(ref,version);},
    async getSources(ref){await message(ref,ref.version);return repo.getSources(ref);},
    async getReplyLinks(ref){await message(ref,ref.version);return repo.getReplyLinks(ref);},
    async getObservations(scope){
      const rows=repo.getObservations(scope);
      for(const row of rows)await conversation(row.conversation);
      return rows;
    },
    async getConversationObservations(ref,options){await conversation(ref);return repo.getConversationObservations(ref,options);},
    async listConversationsPage(projectId,options){await project(projectId);return repo.listConversationsPage(projectId,options);},
    async getSourcesPage(ref,options){await conversation(repo.getMessage(ref,ref.version).conversation);return repo.getSourcesPage(ref,options);},
    async getReplyLinksPage(ref,options){await conversation(repo.getMessage(ref,ref.version).conversation);return repo.getReplyLinksPage(ref,options);},
  };
}

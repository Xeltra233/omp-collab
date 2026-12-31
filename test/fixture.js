import { AssistantMessageEventStream } from '@oh-my-pi/pi-ai';

// Deterministic local RPC partner: calls the real plugin through OMP's tool dispatcher.
export default function fixture(pi) {
  let seq = 0;
  pi.registerProvider('collab-test', {
    baseUrl:'http://127.0.0.1/unused', apiKey:'offline-fixture', api:'collab-test-api',
    models:['before','after'].map(id=>({id,name:id,reasoning:false,input:['text'],
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:128000,maxTokens:1024})),
    streamSimple(model,ctx) {
      const output = new AssistantMessageEventStream();
      const last = ctx.messages.findLast(m=>m.role==='toolResult' || m.role==='user');
      const prompt = (typeof last.content === 'string' ? last.content : last.content.filter(b=>b.type==='text').map(b=>b.text).join('')).replace(/^<system-reminder>[\s\S]*?<\/system-reminder>/,'').trim();
      const message = {role:'assistant',api:model.api,provider:model.provider,model:model.id,timestamp:Date.now(),
        stopReason:'stop',usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
      let params, toolName = 'collab', text = 'normal';
      if (last.role === 'toolResult') {
        text = `tool:${prompt}`;
        if (last.toolName === 'collab' && !last.isError && prompt.startsWith('[')) {
          const item = JSON.parse(prompt).findLast(m=>m.kind==='REVIEW' || m.kind==='ASSIGN');
          if (item?.kind==='ASSIGN') {
            toolName = 'write';
            params = {path:'shared/result.txt',content:'assigned work',i:'Saving assigned result'};
          } else if (item) params = {action:'send',to:item.sender,thread:item.thread,reply:item.id,text:`review:${model.id}:${item.text}`,kind:'RESULT',key:item.id};
        }
      } else if (prompt.startsWith('[omp-collab]')) params = {action:'inbox'};
      else if (prompt.startsWith('call:')) params = JSON.parse(prompt.slice(5));
      else if (prompt.startsWith('[turnflow]')) text = 'continued';
      else if (prompt === 'hit-cap') {
        message.stopReason = 'error';
        message.errorMessage = 'Error Code invalid_request_error: 本会话累计调用已达 100 次上限，请新开会话继续（前面已合格记录不受影响）';
        message.content = [];
        output.push({type:'error',reason:'error',error:message}); output.end(); return output;
      }
      if (params) {
        const toolCall = {type:'toolCall',id:`call_${++seq}`,name:toolName,arguments:params};
        message.content = [toolCall]; message.stopReason = 'toolUse';
        output.push({type:'start',partial:{...message,content:[]}});
        output.push({type:'toolcall_start',contentIndex:0,partial:message});
        output.push({type:'toolcall_delta',contentIndex:0,delta:JSON.stringify(params),partial:message});
        output.push({type:'toolcall_end',contentIndex:0,toolCall,partial:message});
      } else message.content = [{type:'text',text}];
      output.push({type:'done',reason:message.stopReason,message}); output.end(); return output;
    }
  });
}

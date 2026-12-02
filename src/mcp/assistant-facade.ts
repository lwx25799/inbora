import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {WorkbenchAuthority} from '../app/authority.js';
import type {ClientService} from '../app/service.js';
import type {WorkbenchQueries} from '../app/workbench-queries.js';
import type {LocalAssistantGrant} from '../app/local-assistant-contracts.js';
import type {AccountId} from '../contracts/account.js';
import {requireSafe,Blocked,type StoredEvent} from '../core/contracts.js';
import {LocalAssistantOperations} from '../storage/local-assistant-operations.js';
import {LocalAssistantStore} from '../storage/local-assistant-store.js';
import type {EventStore} from '../storage/store.js';
import {AssistantReads} from './assistant-reads.js';
import {assistantTools,operationSchema,type AssistantTool} from './tool-contracts.js';
import {assistantError} from './bridge-contracts.js';
import {draftView,replyView,statusView} from './projections.js';

export const MAX_CONCURRENT_OPERATIONS = 16;

type Inputs={[T in AssistantTool]:{tool:T;input:z.infer<(typeof assistantTools)[T]['inputSchema']>}}[AssistantTool];
type Operation=z.infer<typeof operationSchema>;
type Result=NonNullable<Operation['result']>;
interface Session {token:string;version:number;lastUsed:number;authority:WorkbenchAuthority}

/** Sole assistant-to-service adapter; no GUI operator token or arbitrary command is exposed. */
export class AssistantFacade {
  instanceId:string=randomUUID();
  private readonly operations:LocalAssistantOperations;
  private readonly reads:AssistantReads;
  private readonly sessions=new Map<string,Session>();
  private readonly scopedAuthorities=new Map<AccountId,WorkbenchAuthority>();
  private readonly pending=new Set<Promise<void>>();
  private readonly busy=new Map<string,number>();
  private publicToken:string;
  private closing=false;
  constructor(readonly service:ClientService){
    this.operations=new LocalAssistantOperations(service.store,service.authority.now);
    this.operations.recover();
    this.reads=new AssistantReads(service);
    this.publicToken=service.authority.issueSession(['READ']);
  }
  private readToken():string{
    try{this.service.authority.operator(this.publicToken);}catch{this.publicToken=this.service.authority.issueSession(['READ']);}
    return this.publicToken;
  }
  private targetAccount(input:object):AccountId{
    return 'accountRef' in input&&typeof input.accountRef==='string'?input.accountRef:this.service.accountId;
  }
  private scopedStore(accountRef:AccountId):EventStore{
    if(accountRef===this.service.accountId)return this.service.store;
    requireSafe(this.service.store.schemaVersion()>=4,'ACCOUNT_UNSUPPORTED_SCHEMA3');
    return Object.assign(Object.create(Object.getPrototypeOf(this.service.store) as object) as EventStore,this.service.store,{accountId:accountRef});
  }
  private scopedAssistant(accountRef:AccountId):LocalAssistantStore{
    if(accountRef===this.service.accountId)return this.service.authority.assistant;
    return new LocalAssistantStore(this.scopedStore(accountRef),this.service.authority.now);
  }
  private scopedEvent(eventId:string,accountRef:AccountId):StoredEvent{
    return this.scopedStore(accountRef).event(eventId);
  }
  private scopedReads(accountRef:AccountId,assistantStore:LocalAssistantStore):AssistantReads{
    if(accountRef===this.service.accountId)return this.reads;
    const store=this.scopedStore(accountRef);
    const usesPrimaryAssistant=assistantStore===this.service.authority.assistant;
    const authority=usesPrimaryAssistant?this.service.authority:Object.assign(
      Object.create(Object.getPrototypeOf(this.service.authority) as object) as WorkbenchAuthority,
      this.service.authority,
      {
        store,
        accountId:accountRef,
        assistant:assistantStore,
        assistantVersion:(tok:string)=>{
          try{
            const opId=this.service.authority.operator(tok).id;
            return assistantStore.session(opId);
          }catch{return null;}
        },
      },
    );
    const root=this.service.accounts?.getWebRuntime?.(accountRef)?.accountRoot??this.service.browser.root;
    const scopedService={
      accountId:accountRef,
      store,
      authority,
      browser:{...this.service.browser,root},
      dispatch:(tok:string,body:unknown)=>this.service.dispatch(tok,body,accountRef),
    } as unknown as ClientService;
    return new AssistantReads(scopedService);
  }
  private session(id:string,version:number,authority:WorkbenchAuthority=this.service.authority,scopeKey=this.service.accountId):string{
    const sessionKey=scopeKey===this.service.accountId?id:`${id}:${scopeKey}`;
    const now=this.service.authority.now();
    for(const [key,item] of this.sessions)if(key!==sessionKey&&now-item.lastUsed>120_000&&!this.busy.has(item.token)){
      let active:unknown;
      try{
        const operator=item.authority.operator(item.token).id;
        active=this.service.store.db.prepare(`SELECT 1 FROM manual_send_commands WHERE operator_id=?
          AND status IN ('PREPARING','PREVIEW','QUEUED','PREFLIGHT','SENDING') LIMIT 1`).get(operator);
      }catch{/* An expired or revoked session cannot block unrelated new sessions. */}
      if(!active){item.authority.revoke(item.token);this.sessions.delete(key);}
    }
    const old=this.sessions.get(sessionKey);
    if(old&&old.version===version&&old.authority===authority){
      try{old.authority.operator(old.token);old.lastUsed=now;return old.token;}catch{/* Session expiry requires fresh selection. */}
    }
    if(old)old.authority.revoke(old.token);
    requireSafe(this.sessions.has(sessionKey)||this.sessions.size<64,'ASSISTANT_SESSION_LIMIT');
    const token=authority.issueAssistantSession(version);
    this.sessions.set(sessionKey,{token,version,lastUsed:now,authority});
    return token;
  }
  private scopedAuthority(accountRef:AccountId):WorkbenchAuthority{
    if(accountRef===this.service.accountId)return this.service.authority;
    let cached=this.scopedAuthorities.get(accountRef);
    if(!cached){
      cached=new WorkbenchAuthority(this.scopedStore(accountRef),this.service.authority.now,accountRef);
      this.scopedAuthorities.set(accountRef,cached);
    }
    return cached;
  }
  private authorize(sessionId:string,accountRef:AccountId,permission:'read'|'editControl'){
    const primaryAssistant=this.service.authority.assistant;
    if(accountRef===this.service.accountId){
      const grant=primaryAssistant.require(permission);
      return {grant,assistant:primaryAssistant,token:this.session(sessionId,grant.version)};
    }
    const scopedAssistant=this.scopedAssistant(accountRef);
    if(scopedAssistant.active()||scopedAssistant.hasGrantHistory()){
      const grant=scopedAssistant.require(permission);
      const primaryActive=primaryAssistant.active();
      if(primaryActive){
        return {grant,assistant:scopedAssistant,token:this.session(sessionId,primaryActive.version)};
      }
      const scopedAuthority=this.scopedAuthority(accountRef);
      return {grant,assistant:scopedAssistant,token:this.session(sessionId,grant.version,scopedAuthority,accountRef)};
    }
    const grant=primaryAssistant.require(permission);
    return {grant,assistant:primaryAssistant,token:this.session(sessionId,grant.version)};
  }
  async dispatch(sessionId:string,name:string,args:unknown):Promise<unknown>{
    requireSafe(!this.closing,'APP_NOT_RUNNING');z.uuid().parse(sessionId);
    requireSafe(Object.hasOwn(assistantTools,name),'ASSISTANT_TOOL_NOT_ALLOWED');
    const tool=name as AssistantTool;
    const request={tool,input:assistantTools[tool].inputSchema.parse(args)} as Inputs;
    await this.service.assistantConnected();
    const result=await this.invoke(sessionId,request);
    const parsed=assistantTools[tool].outputSchema.safeParse(result);
    requireSafe(parsed.success,'ASSISTANT_RESPONSE_INVALID');return parsed.data;
  }
  private async invoke(sessionId:string,request:Inputs):Promise<unknown>{
    const authority=this.service.authority;
    const accountRef=this.targetAccount(request.input);
    if(request.tool==='inbora_get_status'){
      const assistantState=accountRef===this.service.accountId?authority.assistant.state():this.scopedAssistant(accountRef).state();
      return statusView(
        await this.service.dispatch(this.readToken(),{command:'getStatus'},accountRef) as ReturnType<WorkbenchQueries['status']>,
        assistantState,this.instanceId);
    }
    if(request.tool==='inbora_get_diagnostics'){
      const data=await this.service.dispatch(this.readToken(),{command:'getDiagnostics'},accountRef) as import('../app/diagnostics.js').DiagnosticsSnapshot;
      return {version:data.version,timeRangeSupported:data.timeRangeSupported,
        model:{total:data.model.total,groups:data.model.groups.slice(0,100)},blockers:data.blockers,collection:data.collection,
        ...(data.browserResources?{browserResources:data.browserResources}:{})};
    }
    if(request.tool==='inbora_get_operation')return this.operation(request.input.operationId);
    if(request.tool==='inbora_list_inbox'||request.tool==='inbora_get_thread'||request.tool==='inbora_inspect_preview'){
      const {assistant,token}=this.authorize(sessionId,accountRef,'read');
      const reads=this.scopedReads(accountRef,assistant);
      if(request.tool==='inbora_list_inbox'){
        const {accountRef:_accountRef,...inboxInput}=request.input;
        return reads.inbox(token,inboxInput);
      }
      if(request.tool==='inbora_get_thread')return reads.thread(token,request.input.eventId,request.input.timelineBefore);
      return reads.preview(token,request.input.eventId);
    }
    const {grant,assistant,token}=this.authorize(sessionId,accountRef,'editControl');
    const eventId='eventId' in request.input?request.input.eventId:null;
    if(eventId){
      const event=this.scopedEvent(eventId,accountRef);
      assistant.requireEvent('read',event,grant.version);assistant.requireEvent('editControl',event,grant.version);
      if(!['inbora_refresh_preview','inbora_close_reply'].includes(request.tool))assistant.requireText(event);
    }
    const id=request.input.operationId;
    const existing=this.service.store.db.prepare('SELECT 1 FROM assistant_operations WHERE operation_id=?').get(id);
    if(!existing)requireSafe(this.pending.size<MAX_CONCURRENT_OPERATIONS,'ASSISTANT_BUSY');
    if(!this.operations.begin(id,request.tool,request.input,grant.version,eventId))return this.operation(id);
    this.busy.set(token,(this.busy.get(token)??0)+1);
    // Acceptance is committed before starting asynchronous work. Repeated requests only query this record.
    const task=Promise.resolve().then(async()=>{
      requireSafe(!this.closing,'APP_NOT_RUNNING');assistant.require('editControl',grant.version);
      const result=await this.execute(token,grant,request,accountRef,assistant);
      this.operations.finish(id,result);
    }).catch(error=>this.operations.fail(id,assistantError(error))).finally(()=>{
      const left=(this.busy.get(token)??1)-1;if(left)this.busy.set(token,left);else this.busy.delete(token);
      this.pending.delete(task);this.service.events.emit('update',{event:'status_updated'});
    });
    this.pending.add(task);return this.operation(id);
  }
  private binding(token:string,input:{eventId:string;selectionId:string;generation:number;contextVersion:string;expectedVersion:number}):void{
    const a=this.service.authority,event=this.service.store.event(input.eventId),version=a.assistantVersion(token)!;
    a.assistant.requireEvent('read',event,version);a.assistant.requireEvent('editControl',event,version);a.assistant.requireText(event);
    a.requireSelection(token,input.eventId,input.selectionId);a.requireOwner(token,event,input.generation);
    requireSafe(a.contextVersion(event)===input.contextVersion,'CONTEXT_VERSION_CONFLICT');
    requireSafe((a.draftFor(input.eventId)?.version??0)===input.expectedVersion,'DRAFT_VERSION_CONFLICT');
    a.renew(token,input.eventId,input.generation);
  }
  private scopedBinding(
    input:{eventId:string;selectionId:string;generation:number;contextVersion:string;expectedVersion:number},
    accountRef:AccountId,
    assistant:LocalAssistantStore,
    grantVersion:number,
  ):void{
    const store=this.scopedStore(accountRef),event=store.event(input.eventId);
    assistant.requireEvent('read',event,grantVersion);assistant.requireEvent('editControl',event,grantVersion);assistant.requireText(event);
    const auth=new WorkbenchAuthority(store,this.service.authority.now,accountRef);
    requireSafe(auth.contextVersion(event)===input.contextVersion,'CONTEXT_VERSION_CONFLICT');
    requireSafe((auth.draftFor(input.eventId)?.version??0)===input.expectedVersion,'DRAFT_VERSION_CONFLICT');
  }
  private async execute(token:string,grant:LocalAssistantGrant,r:Inputs,accountRef:AccountId,assistant:LocalAssistantStore):Promise<Result>{
    const a=this.service.authority;
    switch(r.tool){
      case 'inbora_sync_inbox':{
        const s=await this.service.dispatch(token,{command:'syncInbox'},accountRef) as ReturnType<WorkbenchQueries['status']>;
        return {kind:'sync',runId:s.sync.runId};
      }
      case 'inbora_mark_all_read':{
        const value=await this.service.dispatch(token,{command:'markInboxRead'},accountRef) as {marked:number};return {kind:'read',marked:value.marked};
      }
      case 'inbora_set_automatic_reply':
        await this.service.dispatch(token,{command:'setAutomaticReply',enabled:r.input.enabled},accountRef);
        return {kind:'automatic',enabled:r.input.enabled};
      case 'inbora_emergency_stop':
        await this.service.dispatch(token,{command:'emergencyStop'});return {kind:'stop',emergencyStopped:true};
      case 'inbora_refresh_preview':{
        assistant.requireEvent('read',this.scopedEvent(r.input.eventId,accountRef),grant.version);
        const result=await this.service.dispatch(token,{command:'getMessagePreview',eventId:r.input.eventId,refresh:true},accountRef) as {scheduled:boolean};
        return {kind:'preview',scheduled:result.scheduled};
      }
      case 'inbora_open_reply':{
        const event=this.scopedEvent(r.input.eventId,accountRef);
        assistant.requireEvent('read',event,grant.version);assistant.requireText(event);
        requireSafe(!this.service.store.db.prepare('SELECT id FROM send_intents WHERE event_id=?').get(event.id),'ASSISTANT_EXISTING_INTENT');
        const selectionId=randomUUID();
        const detail=await this.service.dispatch(token,{command:'openHumanDialog',eventId:event.id,selectionId},accountRef) as ReturnType<WorkbenchQueries['thread']>;
        return accountRef===this.service.accountId?this.reads.reply(token,event.id,selectionId):replyView(detail,selectionId);
      }
      case 'inbora_save_draft':{
        if(accountRef===this.service.accountId)this.binding(token,r.input);
        else this.scopedBinding(r.input,accountRef,assistant,grant.version);
        const saved=await this.service.dispatch(token,{command:'saveDraft',eventId:r.input.eventId,generation:r.input.generation,
          expectedVersion:r.input.expectedVersion,text:r.input.text,suggestionId:null},accountRef) as ReturnType<WorkbenchAuthority['draftFor']>;
        const draft=accountRef===this.service.accountId?draftView(a.draftFor(r.input.eventId))!:draftView(saved)!;
        return {kind:'saved',eventId:r.input.eventId,draft};
      }
      case 'inbora_generate_suggestion':{
        if(accountRef===this.service.accountId)this.binding(token,r.input);
        else this.scopedBinding(r.input,accountRef,assistant,grant.version);
        const result=await this.service.dispatch(token,{command:'generateSuggestion',eventId:r.input.eventId,draftVersion:r.input.expectedVersion},accountRef) as {id:string;text:string;stale:boolean};
        if(accountRef===this.service.accountId)this.binding(token,r.input);
        else this.scopedBinding(r.input,accountRef,assistant,grant.version);
        return {kind:'suggestion',eventId:r.input.eventId,id:result.id,text:result.text,stale:result.stale};
      }
      case 'inbora_send_reply':{
        if(accountRef===this.service.accountId)this.binding(token,r.input);
        else this.scopedBinding(r.input,accountRef,assistant,grant.version);
        assistant.requireEvent('send',this.scopedEvent(r.input.eventId,accountRef),grant.version);
        const {operationId,accountRef:_accountRef,...input}=r.input;
        await this.service.dispatch(token,{command:'sendHumanReply',commandId:operationId,input:{...input,suggestionId:null}},accountRef);
        return this.sendResult(operationId,accountRef);
      }
      case 'inbora_close_reply':
        await this.service.dispatch(token,{command:'closeHumanDialog',eventId:r.input.eventId,generation:r.input.generation},accountRef);
        return {kind:'closed',eventId:r.input.eventId};
      default:throw new Blocked('ASSISTANT_TOOL_NOT_ALLOWED');
    }
  }
  private sendResult(id:string,accountRef?:AccountId):Extract<Result,{kind:'send'}>{
    const resolvedAccount=accountRef??(this.service.store.db.prepare(
      'SELECT e.account_id FROM manual_send_commands c JOIN inbound_events e ON e.id=c.event_id WHERE c.command_id=?',
    ).pluck().get(id) as AccountId|undefined)??this.service.accountId;
    const row=resolvedAccount===this.service.accountId
      ? this.service.authority.command(id)
      : (() => {
          const found=this.service.store.db.prepare(
            'SELECT c.* FROM manual_send_commands c JOIN inbound_events e ON e.id=c.event_id WHERE c.command_id=? AND e.account_id=?',
          ).get(id,resolvedAccount) as ReturnType<WorkbenchAuthority['command']>|undefined;
          requireSafe(found,'COMMAND_NOT_FOUND');
          return found;
        })();
    const reason=row.reason===null?null:/^[A-Z][A-Z0-9_]{0,99}$/u.test(row.reason)?row.reason:
      row.reason.startsWith('POST_INTENT_FAILURE:')?'POST_INTENT_FAILURE':'PRIVATE_DIAGNOSTICS';
    return {kind:'send',commandId:id,status:row.status,intentId:row.intent_id,reason};
  }
  private operation(id:string):Operation{
    const row=this.operations.get(id);
    let result=row.result as Result|null,state=row.state,error=row.error;
    if(row.tool==='inbora_send_reply'&&this.service.store.db.prepare('SELECT command_id FROM assistant_commands WHERE command_id=?').get(id)){
      result=this.sendResult(id);
      state=result.status==='CONFIRMED'?'SUCCEEDED':result.status==='UNCERTAIN'?'UNKNOWN':result.status==='FAILED_BEFORE_CLICK'?'FAILED':'RUNNING';
      error=result.reason;
    }
    let canRead=false;
    try{
      if(row.eventId){
        const eventAccount=(this.service.store.db.prepare('SELECT account_id FROM inbound_events WHERE id=?')
          .pluck().get(row.eventId) as AccountId|undefined)??this.service.accountId;
        this.scopedAssistant(eventAccount).requireEvent('read',this.scopedEvent(row.eventId,eventAccount),row.grantVersion);
      }else{
        const grantAccount=this.service.store.schemaVersion()>=4
          ? (this.service.store.db.prepare('SELECT account_id FROM account_grant_bindings WHERE grant_version=?')
              .pluck().get(row.grantVersion) as AccountId|undefined)??this.service.accountId
          : this.service.accountId;
        this.scopedAssistant(grantAccount).require('editControl',row.grantVersion);
      }
      canRead=true;
    }catch{/* A known operation ID may report completion after revoke, but cannot expose old private text. */}
    return operationSchema.parse({operationId:id,tool:row.tool,state,eventId:canRead?row.eventId:null,
      result:canRead||result?.kind==='send'?result:null,error,createdAt:row.createdAt,updatedAt:row.updatedAt});
  }
  async drain():Promise<void>{await Promise.allSettled([...this.pending]);}
  async close():Promise<void>{
    this.closing=true;await this.drain();
    for(const session of this.sessions.values())session.authority.revoke(session.token);
    this.sessions.clear();this.service.authority.revoke(this.publicToken);
  }
}

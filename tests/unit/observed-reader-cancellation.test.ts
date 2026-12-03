import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {expect,test,vi} from 'vitest';
import type {BrowserContext, Page} from 'playwright';
import {ObservedDmReply} from '../../src/adapters/observed-dm-reply.js';
import {ObservedReader} from '../../src/adapters/observed-reader.js';
import {Blocked,DEFAULT_ACCOUNT_ID} from '../../src/core/contracts.js';
import {BrowserWorkerHost} from '../../src/workers/browser-worker-host.js';
import {WorkerBrowserLifecycle} from '../../src/workers/worker-browser-lifecycle.js';
import {dmReplyMapping, observedMapping} from '../fixtures/observed-site.js';

function setup(behavior:'never'|'resolve'|'metadata'){
  const controller=new AbortController(),locator=vi.fn(),waitForFunction=vi.fn(async()=>{});
  const evaluate=vi.fn(async()=>{
    if(behavior==='never')throw Error('UNEXPECTED_PAGE_EVALUATE');
    controller.abort();if(behavior==='metadata')throw Error('OBSERVATION_DM_METADATA_NOT_READY');
    return {events:[],loaded:0,unsupported:0,evidenceId:'synthetic-cancelled'};
  });
  const page={evaluate,locator,waitForFunction} as unknown as Page;
  return {controller,evaluate,locator,waitForFunction,reader:new ObservedReader(page,observedMapping('http://127.0.0.1:1'),undefined,controller.signal)};
}

test('a cancelled inspection never evaluates or selects a late conversation',async()=>{
  const f=setup('never');f.controller.abort();await expect(f.reader.dm(0)).rejects.toThrow('OBSERVATION_CANCELLED');
  expect(f.evaluate).not.toHaveBeenCalled();expect(f.locator).not.toHaveBeenCalled();expect(f.waitForFunction).not.toHaveBeenCalled();
});

test.each(['resolve','metadata'] as const)('cancellation during page capture ends before any locator or readiness retry: %s',async behavior=>{
  const f=setup(behavior);await expect(f.reader.dm(0)).rejects.toThrow('OBSERVATION_CANCELLED');
  expect(f.evaluate).toHaveBeenCalledTimes(1);expect(f.locator).not.toHaveBeenCalled();
});

test('cancellation mid-wait aborts guard waitForFunction immediately without unhandled rejection',async()=>{
  const controller=new AbortController();
  let rejectWait!: (err: Error) => void;
  const waitForFunction=vi.fn(()=>new Promise<void>((_resolve,reject)=>{rejectWait=reject;}));
  const evaluate=vi.fn(async()=>({events:[],loaded:0,unsupported:0,evidenceId:'never'}));
  const page={evaluate,waitForFunction} as unknown as Page;
  const reader=new ObservedReader(page,observedMapping('http://127.0.0.1:1'),undefined,controller.signal);

  const pending=reader.guard();
  expect(waitForFunction).toHaveBeenCalledTimes(1);
  controller.abort();
  const outcome=await Promise.race([
    pending.then(()=>'RESOLVED',err=>err instanceof Error?err.message:String(err)),
    new Promise<string>(resolve=>setTimeout(()=>resolve('TIMED_OUT'),100)),
  ]);
  expect(outcome).toBe('OBSERVATION_CANCELLED');
  rejectWait(new Error('Target closed'));
  await new Promise(resolve=>setTimeout(resolve,10));
  expect(evaluate).not.toHaveBeenCalled();
});

test('cancellation mid-wait aborts comments readiness waitForFunction as OBSERVATION_CANCELLED instead of hanging',async()=>{
  const controller=new AbortController();
  let waitCalls=0;
  let rejectReady!: (err: Error) => void;
  const waitForFunction=vi.fn(()=>{
    waitCalls++;
    if(waitCalls<=2)return Promise.resolve();
    return new Promise<void>((_resolve,reject)=>{rejectReady=reject;});
  });
  const evaluate=vi.fn(async(_fn:unknown,arg?:unknown)=>{
    if(typeof arg==='string')return true;
    return {events:[],loaded:0,unsupported:0,evidenceId:'ok'};
  });
  const mapping=observedMapping('http://127.0.0.1:1');
  const page={url:()=>mapping.works[0]!.url,evaluate,waitForFunction} as unknown as Page;
  const reader=new ObservedReader(page,mapping,undefined,controller.signal);

  const pending=reader.comments(0,true,0,{holdScroll:true,stay:true});
  await vi.waitFor(()=>expect(waitCalls).toBe(3));
  controller.abort();
  const outcome=await Promise.race([
    pending.then(()=>'RESOLVED',err=>err instanceof Error?err.message:String(err)),
    new Promise<string>(resolve=>setTimeout(()=>resolve('TIMED_OUT'),100)),
  ]);
  expect(outcome).toBe('OBSERVATION_CANCELLED');
  rejectReady(new Error('Target closed'));
  await new Promise(resolve=>setTimeout(resolve,10));
});

test('cancellation mid-wait aborts navigate waitForNavigation immediately without unhandled rejection',async()=>{
  const controller=new AbortController();
  let rejectNav!: (err: Error) => void;
  const waitForFunction=vi.fn(async()=>{});
  const waitForNavigation=vi.fn(()=>new Promise<null>((_resolve,reject)=>{rejectNav=reject;}));
  const evaluate=vi.fn(async()=>({events:[],loaded:0,unsupported:0,evidenceId:'ok'}));
  const mapping=observedMapping('http://127.0.0.1:1');
  const page={evaluate,waitForFunction,waitForNavigation} as unknown as Page;
  const reader=new ObservedReader(page,mapping,undefined,controller.signal);

  const pending=reader.navigate(mapping.works[0]!.url);
  await vi.waitFor(()=>expect(waitForNavigation).toHaveBeenCalledTimes(1));
  controller.abort();
  const outcome=await Promise.race([
    pending.then(()=>'RESOLVED',err=>err instanceof Error?err.message:String(err)),
    new Promise<string>(resolve=>setTimeout(()=>resolve('TIMED_OUT'),100)),
  ]);
  expect(outcome).toBe('OBSERVATION_CANCELLED');
  rejectNav(new Error('Target closed'));
  await new Promise(resolve=>setTimeout(resolve,10));
});

test('cancellation while navigate evaluate is still in flight waits for evaluate to settle before rejecting',async()=>{
  const controller=new AbortController();
  let resolveEval!: (value: unknown) => void;
  let rejectNav!: (err: Error) => void;
  const waitForFunction=vi.fn(async()=>{});
  const waitForNavigation=vi.fn(()=>new Promise<null>((_resolve,reject)=>{rejectNav=reject;}));
  let evalCalls=0;
  const evaluate=vi.fn(()=>{
    evalCalls++;
    if(evalCalls===1)return Promise.resolve({events:[],loaded:0,unsupported:0,evidenceId:'identity'});
    return new Promise(resolve=>{resolveEval=resolve;});
  });
  const mapping=observedMapping('http://127.0.0.1:1');
  const page={evaluate,waitForFunction,waitForNavigation} as unknown as Page;
  const reader=new ObservedReader(page,mapping,undefined,controller.signal);

  const pending=reader.navigate(mapping.works[0]!.url);
  await vi.waitFor(()=>expect(evalCalls).toBe(2));
  controller.abort();
  const early=await Promise.race([
    pending.then(()=>'RESOLVED',()=>'REJECTED'),
    new Promise<string>(resolve=>setTimeout(()=>resolve('STILL_WAITING_FOR_EVAL'),40)),
  ]);
  expect(early).toBe('STILL_WAITING_FOR_EVAL');

  resolveEval({events:[],loaded:0,unsupported:0,evidenceId:'nav'});
  await expect(pending).rejects.toThrow('OBSERVATION_CANCELLED');
  rejectNav(new Error('Target closed'));
  await new Promise(resolve=>setTimeout(resolve,10));
});

test('cancellation mid-goto on cold about:blank comments page aborts immediately without unhandled rejection',async()=>{
  const controller=new AbortController();
  let rejectGoto!: (err: Error) => void;
  const goto=vi.fn(()=>new Promise<null>((_resolve,reject)=>{rejectGoto=reject;}));
  const evaluate=vi.fn(async()=>true);
  const mapping=observedMapping('http://127.0.0.1:1');
  const page={url:()=>'about:blank',evaluate,goto} as unknown as Page;
  const reader=new ObservedReader(page,mapping,undefined,controller.signal);

  const pending=reader.comments(0);
  await vi.waitFor(()=>expect(goto).toHaveBeenCalledTimes(1));
  controller.abort();
  const outcome=await Promise.race([
    pending.then(()=>'RESOLVED',err=>err instanceof Error?err.message:String(err)),
    new Promise<string>(resolve=>setTimeout(()=>resolve('TIMED_OUT'),100)),
  ]);
  expect(outcome).toBe('OBSERVATION_CANCELLED');
  rejectGoto(new Error('Target closed'));
  await new Promise(resolve=>setTimeout(resolve,10));
});

test('WorkerBrowserLifecycle.pageFor aborts in-flight page.goto promptly and preserves Blocked abort reason',async()=>{
  const lifecycle=new WorkerBrowserLifecycle('D:\\synthetic-profile','douyin',false,async()=>null,{
    hasPrepared:()=>false,consumePrepared:()=>undefined,restorePrepared:()=>{},
    onContextClosed:()=>{},disposeActiveTarget:async()=>{},
  });
  let rejectGoto!: (err: Error) => void;
  const page={
    isClosed:()=>false,
    url:()=>'about:blank',
    addInitScript:vi.fn(async()=>{}),
    goto:vi.fn(()=>new Promise<null>((_resolve,reject)=>{rejectGoto=reject;})),
  } as unknown as Page;
  (lifecycle as unknown as {pages:Record<string,Page>}).pages={DIRECT_MESSAGE:page};

  const controller=new AbortController();
  const pending=lifecycle.pageFor('DIRECT_MESSAGE','http://127.0.0.1:1','reply',controller.signal);
  await vi.waitFor(()=>expect(page.goto).toHaveBeenCalledTimes(1));
  controller.abort(new Blocked('EMERGENCY_STOPPED'));
  const outcome=await Promise.race([
    pending.then(()=>'RESOLVED',err=>err instanceof Error?err.message:String(err)),
    new Promise<string>(resolve=>setTimeout(()=>resolve('TIMED_OUT'),100)),
  ]);
  expect(outcome).toBe('EMERGENCY_STOPPED');
  rejectGoto(new Error('Target closed'));
  await new Promise(resolve=>setTimeout(resolve,10));
});

test('WorkerBrowserLifecycle.pageFor closes temporary verify page when signal aborts mid-goto',async()=>{
  const lifecycle=new WorkerBrowserLifecycle('D:\\synthetic-profile','douyin',false,async()=>null,{
    hasPrepared:()=>false,consumePrepared:()=>undefined,restorePrepared:()=>{},
    onContextClosed:()=>{},disposeActiveTarget:async()=>{},
  });
  let closed=false;
  let rejectGoto!: (err: Error) => void;
  const verifyPage={
    isClosed:()=>closed,
    url:()=>'about:blank',
    addInitScript:vi.fn(async()=>{}),
    goto:vi.fn(()=>new Promise<null>((_resolve,reject)=>{rejectGoto=reject;})),
    close:vi.fn(async()=>{closed=true;}),
  } as unknown as Page;
  const mockCtx={newPage:vi.fn(async()=>verifyPage)} as unknown as BrowserContext;
  (lifecycle as unknown as {context:BrowserContext}).context=mockCtx;

  const controller=new AbortController();
  const pending=lifecycle.pageFor('COMMENT_NOTIFICATION','http://127.0.0.1:1/work/1','verify',controller.signal);
  await vi.waitFor(()=>expect(verifyPage.goto).toHaveBeenCalledTimes(1));
  controller.abort();
  const outcome=await Promise.race([
    pending.then(()=>'RESOLVED',err=>err instanceof Error?err.message:String(err)),
    new Promise<string>(resolve=>setTimeout(()=>resolve('TIMED_OUT'),100)),
  ]);
  expect(outcome).toBe('OBSERVATION_CANCELLED');
  expect(verifyPage.close).toHaveBeenCalledTimes(1);
  expect(lifecycle.verifyPages.COMMENT_NOTIFICATION).toBeUndefined();
  rejectGoto(new Error('Target closed'));
  await new Promise(resolve=>setTimeout(resolve,10));
});

test('ObservedDmReply.verifyExisting aborts refresh waitForNavigation promptly on readonlySignal without unhandled rejection',async()=>{
  const controller=new AbortController();
  const mapping=dmReplyMapping('http://127.0.0.1:1');
  const peer=mapping.observation.peers[0]!;
  const notBefore='2026-12-03T00:00:00.000Z';
  const event={
    id:'evt-1',
    accountId:DEFAULT_ACCOUNT_ID,
    channel:'DIRECT_MESSAGE' as const,
    platformEventId:'msg-in-1',
    conversationId:peer.conversationId,
    videoId:null,
    commentId:null,
    actorId:peer.uid!,
    actorName:'customer',
    direction:'INCOMING' as const,
    kind:'DM' as const,
    text:'hello',
    occurredAt:'2026-12-02T23:59:00.000Z',
    evidenceId:'ev-in-1',
  };
  let rejectNav!: (err: Error) => void;
  let refreshStarted!: () => void;
  const refreshCalled=new Promise<void>(resolve=>{refreshStarted=resolve;});
  const waitForNavigation=vi.fn(()=>new Promise<null>((_resolve,reject)=>{rejectNav=reject;}));
  const waitForFunction=vi.fn(async()=>{});
  const locator=vi.fn(()=>({
    isVisible:vi.fn(async()=>true),
    waitFor:vi.fn(async()=>{}),
    click:vi.fn(async()=>{}),
  }));
  const evaluate=vi.fn(async(_fn:unknown,arg?:{action?:string;channel?:string})=>{
    if(arg?.channel){
      return {events:[],loaded:1,unsupported:0,evidenceId:'dm-ev'};
    }
    if(arg?.action==='refresh'){
      refreshStarted();
      return {
        editorText:'',
        editorShape:'',
        context:[],
        latestId:'msg-out-1',
        proofs:[],
      };
    }
    return {
      editorText:'',
      editorShape:'',
      context:[['msg-in-1','INCOMING','hello',event.occurredAt]],
      latestId:'msg-out-1',
      proofs:[{
        id:'msg-out-1',
        ownId:mapping.observation.self.uid,
        targetKey:`DIRECT_MESSAGE:${peer.conversationId}:${peer.uid}`,
        text:'approved reply',
        pending:false,
        sentAt:'2026-12-03T00:00:05.000Z',
      }],
    };
  });
  const page={
    on:vi.fn(),
    off:vi.fn(),
    evaluate,
    locator,
    waitForFunction,
    waitForNavigation,
  } as unknown as Page;
  const adapter=new ObservedDmReply(page,mapping,500,{readonlySignal:controller.signal});
  const pending=adapter.verifyExisting(event,'approved reply',notBefore);
  await Promise.race([refreshCalled,pending]);
  await vi.waitFor(()=>expect(waitForNavigation).toHaveBeenCalledTimes(1));
  controller.abort();
  const outcome=await Promise.race([
    pending.then(()=>'RESOLVED',err=>err instanceof Error?err.message:String(err)),
    new Promise<string>(resolve=>setTimeout(()=>resolve('TIMED_OUT'),100)),
  ]);
  expect(outcome).toBe('VERIFICATION_CANCELLED');
  rejectNav(new Error('Target closed'));
  await new Promise(resolve=>setTimeout(resolve,10));
});

test('BrowserWorkerHost.abortReads skips idle workers and cancels in-flight reads out-of-band without killing worker',async()=>{
  const base=resolve('.local/tests');
  await mkdir(base,{recursive:true});
  const dir=await mkdtemp(join(base,'worker-abort-reads-'));
  const host=new BrowserWorkerHost({profileDir:join(dir,'profile'),mode:'synthetic'});
  try{
    await host.start();
    await host.open({mode:'headless'});
    // Idle worker receives no extra abortReads frame.
    expect(await host.abortReads()).toBe(false);

    // Simulate an active read request so abortReads dispatches out-of-band over stdio to WorkerRuntime.
    const internal=host as unknown as {worker?:{activeReads:number}};
    internal.worker!.activeReads=1;
    try{
      expect(await host.abortReads()).toBe(true);
    }finally{
      internal.worker!.activeReads=0;
    }
    // Worker remains alive and healthy for subsequent operations after non-permanent abortReads.
    const status=await host.status();
    expect(status.state).toBe('OPEN');
  }finally{
    await host.close();
    await rm(dir,{recursive:true,force:true});
  }
});

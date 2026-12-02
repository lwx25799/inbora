import {expect,test,vi} from 'vitest';
import type {Page} from 'playwright';
import {ObservedReader} from '../../src/adapters/observed-reader.js';
import {observedMapping} from '../fixtures/observed-site.js';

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

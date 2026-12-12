import assert from 'node:assert/strict';
import { NonGptAdapter, NonGptEvents } from '../src/non-gpt-compat.mjs';
import { chatRequest } from '../src/chat-compat.mjs';
import { normalizeGptHistory } from '../src/history-compat.mjs';
import { ssePackets } from '../src/sse.mjs';
import { Readable } from 'node:stream';
const sample={model:'future-vendor/new-model',tools:[{type:'namespace',name:'functions',tools:[
 {type:'custom',name:'exec',format:{type:'text'}},{type:'function',name:'wait',parameters:{type:'object'}}]}],
 reasoning:{effort:'ultra',context:'all_turns'},input:[
 {type:'reasoning',id:'rs_native',encrypted_content:'opaque'},
 {type:'additional_tools',id:'at_legacy',tools:[{type:'function',name:'other',parameters:{type:'object'}}]},
 {type:'custom_tool_call',id:'ctc_x',name:'exec',namespace:'functions',call_id:'c1',input:'text("中文");'},
 {type:'custom_tool_call_output',call_id:'c1',output:'中文'}],tool_choice:{type:'custom',name:'exec',namespace:'functions'}};
const snapshot=JSON.stringify(sample),adapter=new NonGptAdapter(sample),wire=adapter.request();
assert.equal(JSON.stringify(sample),snapshot);assert.equal(wire.reasoning.effort,'ultra');assert(!wire.reasoning.context);
assert.equal(wire.input.length,2);assert.equal(wire.input[0].call_id,wire.input[1].call_id);
assert.equal(JSON.parse(wire.input[0].arguments).input,'text("中文");');assert(wire.tools.every(t=>t.type==='function'));
const name=wire.tool_choice.name, stream=new NonGptEvents(adapter),raw='text("中文\\path");\nnext()', args=JSON.stringify({input:raw});
const item={type:'function_call',id:'msg_badtool',name,call_id:'c1',arguments:''};
const added=stream.convert({type:'response.output_item.added',output_index:0,item})[0];
assert.equal(added.item.type,'custom_tool_call');assert.equal(added.item.id,'ctc_badtool');
for(const delta of [args.slice(0,6),args.slice(6)])assert.deepEqual(stream.convert({type:'response.function_call_arguments.delta',output_index:0,item_id:item.id,delta}),[]);
const done=stream.convert({type:'response.function_call_arguments.done',output_index:0,item_id:item.id,arguments:args});
assert.deepEqual(done,[]);
const finished=stream.convert({type:'response.output_item.done',output_index:0,item});
assert.equal(finished[0].delta,raw);assert.equal(finished[0].item_id,added.item.id);
assert.equal(finished.at(-1).item.input,raw);
const completed=stream.convert({type:'response.completed',response:{output:[item]}})[0];assert.equal(completed.response.output[0].input,raw);
assert.equal(completed.response.output[0].id,added.item.id);
const thought=adapter.item({type:'reasoning',id:'msg_thought',summary:[]});assert.equal(thought.id,adapter.reasoningPrefix+'thought');
assert.equal(normalizeGptHistory({input:[thought]}).payload.input.length,0);
const readable={type:'reasoning',id:'rs_native',encrypted_content:'opaque',summary:[{type:'summary_text',text:'Keep test number 7395'}]};
const readableWire=new NonGptAdapter({input:[readable]}).request();assert(readableWire.input[0].summary[0].text.includes('7395'));
assert.equal(readableWire.input[0].type,'reasoning');
assert(!JSON.stringify(readableWire).includes('opaque'));assert.equal(readable.encrypted_content,'opaque');
const foreignReadable=adapter.item({...readable,encrypted_content:undefined});
assert.equal(normalizeGptHistory({input:[foreignReadable]}).payload.input[0].summary[0].text,'Keep test number 7395');
assert.equal(readableWire.input[0].summary[0].text,'Keep test number 7395');
assert.throws(()=>adapter.raw('{"input":123}'),e=>e.code==='invalid_upstream_tool_arguments');
assert.throws(()=>new NonGptAdapter({input:[{type:'compaction',encrypted_content:'opaque'}]}).request(),/Restore readable context/);
const oldHistory={model:'Qoder/minimax-m4',input:[
  {type:'compaction',id:'cmp_first',encrypted_content:'hidden',summary:[{type:'summary_text',text:'prior work'}]},
  {type:'item_reference',id:'cmp_first'},{type:'compaction',encrypted_content:'hidden'},
  {type:'message',role:'user',content:'add rows'},
  {type:'custom_tool_call',name:'read',call_id:'keep1',input:'test'},
  {type:'custom_tool_call_output',call_id:'keep1',output:'ok'},
  {type:'message',role:'user',content:'continue'}]};
const oldSnapshot=JSON.stringify(oldHistory);
const history=new NonGptAdapter(oldHistory).request({releaseOriginal:true});
assert.equal(JSON.stringify(oldHistory),oldSnapshot); assert(!JSON.stringify(history).includes('hidden'));
assert.deepEqual(history.input.map(item=>item.type),['message','message','function_call','function_call_output','message']);
assert.equal(history.input[0].content[0].text,'prior work');
assert.equal(history.input[2].call_id,history.input[3].call_id);
const chat=chatRequest(history).messages;
assert.deepEqual(chat.map(message=>message.role),['assistant','user','assistant','tool','user']);
assert.equal(chat[2].tool_calls[0].id,chat[3].tool_call_id);
assert.equal(chat.at(-1).content,'continue');
assert(!JSON.stringify(chat).includes('hidden'));
const trigger={input:[{type:'compaction_trigger'}]}, triggerBefore=JSON.stringify(trigger);
assert.throws(()=>new NonGptAdapter(trigger).request(),e=>e.status===400&&e.code==='incompatible_compaction_provider');
assert.equal(JSON.stringify(trigger),triggerBefore);
assert.equal(normalizeGptHistory(trigger).payload,trigger);
const text='data: '+JSON.stringify({type:'response.output_text.delta',delta:'中文'})+'\r\n\r\ndata: [DONE]';
const packets=[];for await(const p of ssePackets(Readable.from([...Buffer.from(text)].map(x=>Buffer.from([x])))))packets.push(p);
assert.equal(packets[0].data.delta,'中文');assert(packets[1].done);
for (const tail of ['', '\n', '\r\n', '\n\n', '\r\n\r\n']) {
  const wire = 'data: {"type":"small"}' + tail, decoded = [];
  for await (const p of ssePackets(Readable.from([...Buffer.from(wire)].map(x=>Buffer.from([x]))), { maxEventBytes: 64 })) decoded.push(p);
  assert.equal(decoded.length, 1); assert.equal(decoded[0].data.type, 'small');
}
await assert.rejects(async()=>{for await(const p of ssePackets(Readable.from([Buffer.from('data: '+JSON.stringify({value:'X'.repeat(50)}))]),{maxEventBytes:32})){}},/Upstream event exceeds limit/);
console.log(JSON.stringify({passed:true,checks:['immutable request; future model policy','custom/namespace/carrier/tool-choice conversion','GPT thinking filtered without changing effort','stream IDs and final output agree','foreign reasoning remains distinguishable after ID repair','malformed tool input not executed or rewritten','readable history resumes across checkpoints, opaque-only requests fail explicitly','split Unicode/CRLF/EOF SSE']},null,2));

import test from 'node:test';
import assert from 'node:assert/strict';
import * as api from './dist/index.mjs';
// Historical block contents and references are exercised by the real V4 restore suite.
test('V2 does not publish the retired authored-summary API',()=>{
 for(const key of ['prepareAuthored','reviewSummary','serializeSummary'])assert.equal(key in api,false);
 assert.equal(typeof api.readCompressionReceipt,'function');
});
test('gain gate retains both absolute and relative savings requirements',()=>{
 const tokens=api.estimateGain(1000,'short').summaryTokens;
 assert.equal(api.estimateGain(tokens+256,'short').passes,false);
 assert.equal(api.estimateGain(tokens+257,'short').passes,true);
 const text='long '.repeat(4000),n=api.estimateGain(1,text).summaryTokens;
 assert.equal(api.estimateGain(n+300,text).passes,false);
});

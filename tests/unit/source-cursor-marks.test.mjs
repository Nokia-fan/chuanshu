import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceCursorSegments } from '../../shared/domain/source-cursor-marks.mjs';
test('source cursor marks use Unicode codepoints and preserve complete text', () => {
  const text='甲😀乙丙丁';const result=sourceCursorSegments(text,[{start:1,end:3}],[{start:3,end:5}]);
  assert.deepEqual(result.map(({text,kind})=>({text,kind})),[{text:'甲',kind:'plain'},{text:'😀乙',kind:'current'},{text:'丙丁',kind:'preview'}]);
  assert.equal(result.map((item)=>item.text).join(''),text);
});
test('current range has priority over preview overlap and empty ranges do not create text',()=>{
  const result=sourceCursorSegments('abcdef',[{start:2,end:4}],[{start:1,end:6},{start:5,end:5}]);
  assert.equal(result.find((item)=>item.start===2).kind,'current');assert.equal(result.map((item)=>item.text).join(''),'abcdef');
});

import {startBrowserTestRuntime} from './browser-runtime.mjs';

// The story starts with only a name, a position and some live state. Nothing
// here reads user data or calls a remote provider.
export function existingCharacter() {
  return {
    id:'qing', fixed:{name:'阿青',role:'',description:''},
    temporary:{behavior:'读书',expression:'专注',expressionKey:'neutral',psychology:'在等人',
      pose:{upper:'低头',lower:'站立'},location:{path:['阁楼']},present:true,effects:[]},
    variable:{attitude:'友好',effects:[],relationship:{affection:8,trust:9,familiarity:10},memories:[]},
    present:true,location:{path:['阁楼']},sceneParticipation:{mode:'local'}
  };
}

export function profileReply() {
  return {id:'qing',
    fixed:{name:'阿青',gender:'女',role:'旅人',description:'独自旅行的译者。',age:'23岁',
      background:'曾在旧城翻译书信。',mbti:'ISFJ',hairColor:'黑',personalityKeywords:['细心'],
      identityKeywords:['译者'],appearance:'圆脸，眉目清秀',body:'身形匀称'},
    temporary:{holdingItem:''},
    variable:{hairStyle:'齐肩',socialIdentity:'旅人',residentLocation:{path:[]},
      clothing:{underwear:'',underpants:'',top:'衬衫',bottom:'长裤',outerwear:'风衣',socks:'',shoes:'布鞋',other:''}}
  };
}

export async function runtimeProfileFixture(respond=profileReply) {
  const ctx=await startBrowserTestRuntime();
  try {
    const r=ctx.runtime, owner=r.ownerId;
    const ws=await r.library.createWorkspace(owner,{name:'补充资料合成测试'});
    const {document}=await r.documents.importText(owner,ws.id,{title:'雨声',text:'第一章 风雨\n'+'阁楼窗前传来风声。树叶上还沾着雨水。\n'.repeat(60)});
    const connection=await r.connections.save(owner,{name:'模拟',provider:'test',base_url:'http://127.0.0.1:9/v1',chat_model:'synthetic',api_key:'test-only'});
    await r.connections.setActive(owner,connection.id);
    const calls=[];
    r.provider.request=async req=>{
      const input=JSON.parse(req.messages.at(-1).content);
      calls.push(input);
      const character=await respond(calls.length,input);
      return {content:JSON.stringify({candidates:[{character}]}),finish_reason:'stop',model:'synthetic',usage:{input_tokens:1,output_tokens:1}};
    };
    const story=await r.stories.create(owner,{workspace_id:ws.id,document_id:document.id,start_chapter_index:0,
      characters:[existingCharacter()],world:{title:'雨中阁楼',location:{path:['阁楼']}}});
    return {...ctx,calls,owner,story};
  } catch (error) {
    await ctx.cleanup();
    throw error;
  }
}

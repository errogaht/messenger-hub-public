import {parseFragment} from 'parse5';

// Keep URL bytes (including Unicode paths) and code spans outside prose editing.
// The first alternative captures the quote pair around a bare URL separately.
const proseTokens=/[«„“‘‹](?<quotedUrl>https?:\/\/[^\s<>"`]+?)[»”’›](?=$|[\s.,;:!?)}\]])|https?:\/\/[^\s<>"`]+|(?<!`)(?<backticks>`+)(?!`)[\s\S]*?(?<!`)\k<backticks>(?!`)|^(?<fence>~{3,})[^\n]*\n[\s\S]*?^\k<fence>~*[^\S\n]*(?=\n|$)/gm;

function replacePunctuation(text){
 return text
  .replace(/(?<=\p{L})[’‘](?=\p{L})/gu,"'")
  .replace(/[«»‹›“”„‟‘’‚‛]/g,'"')
  .replace(/[‒–—―]/g,'-');
}

function normalizeProse(text){
 let result='',offset=0;
 for(const match of text.matchAll(proseTokens)){
  result+=replacePunctuation(text.slice(offset,match.index));
  const {quotedUrl}=match.groups;
  result+=quotedUrl?'"'+quotedUrl+'"':match[0];
  offset=match.index+match[0].length;
 }
 return result+replacePunctuation(text.slice(offset));
}

/** Edit visible prose before the operation is frozen. Rich HTML uses source
 * locations so links, attributes, and markup never need to be reserialized. */
export function normalizeChatPunctuation(text,format){
 if(format!=='rich_html')return normalizeProse(text);
 const pending=[parseFragment(text,{sourceCodeLocationInfo:true})],edits=[];
 while(pending.length){
  const node=pending.pop();
  if(['code','pre','script','style'].includes(node.tagName))continue;
  pending.push(...(node.childNodes??[]));
  if(node.nodeName!=='#text'||!node.sourceCodeLocation)continue;
  const normalized=normalizeProse(node.value);
  if(normalized===node.value)continue;
  const {startOffset,endOffset}=node.sourceCodeLocation;
  edits.push({startOffset,endOffset,value:normalized.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')});
 }
 for(const {startOffset,endOffset,value} of edits.sort((a,b)=>b.startOffset-a.startOffset)){
  text=text.slice(0,startOffset)+value+text.slice(endOffset);
 }
 return text;
}

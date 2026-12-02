import { expect, test } from 'vitest'
import { verifyImportedContent } from '../server/content-readiness.mjs'
import { errorMessage } from '../server/i18n/index.mjs'

test('reads imported Markdown rather than treating a directory stat as completion',async()=>{
  const calls=[]
  await verifyImportedContent('viking://resources/kb/page',{},async(_config,action,payload)=>{
    calls.push([action,payload])
    if(action==='read' && payload.uri.endsWith('/page'))throw Error('directory')
    if(action==='ls')return [{uri:'viking://resources/other/private.md'},{uri:'viking://resources/kb/page/.abstract.md'},{uri:'viking://resources/kb/page/page.md'}]
    return '正文'
  })
  expect(calls.map(x=>x[0])).toEqual(['read','ls','read'])
  expect(calls.at(-1)[1].uri).toBe('viking://resources/kb/page/page.md')
})
test('does not call an unreadable or summary-only imported directory ready',async()=>{
  const error=await verifyImportedContent('viking://resources/kb/page',{},async(_c,a)=>{
    if(a==='read')throw Error('unreadable')
    return [{uri:'viking://resources/kb/page/.overview.md'}]
  }).catch(e=>e)
  // Its words in Chinese for someone who reads Chinese (docs/i18n.md), and a code of its own.
  expect(error).toMatchObject({code:'VIKING_CONTENT_UNREADY'})
  expect(errorMessage(error,'zh-CN')).toContain('正文')
})

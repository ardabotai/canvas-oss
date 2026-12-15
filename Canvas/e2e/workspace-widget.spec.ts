import {test,expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
const native=readFileSync('../Sources/LensNextApp/WorkspaceWidgetScript.swift','utf8').split('#"""')[1].split('"""#')[0];
test('mirrored controls invoke real events and reject changed or hidden controls',async({page})=>{
  await page.setContent(`<button id="add">Add</button><output id="count">0</output><label>Score <input type="number" value="1" min="0" max="10"></label><label>Ready <input type="checkbox"></label><input type="password" value="private"><button disabled>Disabled</button><div style="opacity:0"><button>Hidden</button></div><select><option value="a">A</option><option value="b">B</option></select>`);
  await page.evaluate(()=>{document.querySelector('#add')!.addEventListener('click',()=>document.querySelector('#count')!.textContent=String(Number(document.querySelector('#count')!.textContent)+1));document.querySelector('input')!.addEventListener('input',e=>document.querySelector('#count')!.textContent=(e.target as HTMLInputElement).value)});
  await page.evaluate(native);
  const snapshot=()=>page.evaluate(()=>(window as any).novaWidgetControls.snapshot());
  let controls=await snapshot();expect(controls.map((c:any)=>c.kind)).toEqual(['button','number','checkbox','select']);
  const button=controls[0];
  const perform=(c:any,operation:string,value:any)=>page.evaluate(({c,operation,value})=>(window as any).novaWidgetControls.perform(c.id,c.fingerprint,operation,value),{c,operation,value});
  expect(await perform(button,'activate',null)).toBe(true);await expect(page.locator('#count')).toHaveText('1');
  expect(await perform(controls[1],'text','4')).toBe(true);await expect(page.locator('#count')).toHaveText('4');
  expect(await perform(controls[1],'text','5')).toBe(false);
  expect(await perform(controls[2],'checked',true)).toBe(true);await expect(page.locator('input[type=checkbox]')).toBeChecked();
  expect(await perform(controls[3],'text','bad')).toBe(false);expect(await perform(controls[3],'text','b')).toBe(true);
  await page.locator('#add').evaluate(e=>e.remove());expect(await perform(button,'activate',null)).toBe(false);
});

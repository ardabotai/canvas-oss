import {expect,it} from 'vitest';
import {commands,parseCommand,mutates} from '../control/commands.mjs';
import {instructionsJson} from '../control/instructions.mjs';
it('accepts authored HTML/CSS/JS without any template catalog',()=>{
 const source='<!doctype html><style>body{margin:0}</style><canvas id="c"></canvas><script>requestAnimationFrame(function draw(){requestAnimationFrame(draw)});window.audio=new AudioContext()</script>';
 const request={operationID:'render-authored',expectedRevision:0,title:'My canvas',format:'html',source};
 expect(parseCommand('render',request)).toEqual(request);
 expect(mutates('render')).toBe(true);
 expect(commands).not.toHaveProperty('list_templates');
 expect(instructionsJson()).not.toHaveProperty('catalog');
 expect(()=>parseCommand('render',{operationID:'old',expectedRevision:0,slug:'weather'})).toThrow();
 expect(()=>parseCommand('list_templates',{})).toThrow();
});

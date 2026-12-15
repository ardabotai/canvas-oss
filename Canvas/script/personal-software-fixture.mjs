// Harness qualification only: authored source is never reported as model quality.
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
const output=process.argv[2];if(!output)throw Error('Pass output path');
const corpusBytes=await readFile('../evals/personal-software-v1.json');
const corpus=JSON.parse(corpusBytes);
const tasks=['team-score','set-counter'].map(id=>corpus.tasks.find(t=>t.id===id));
const source=title=>`import React from 'react';import {Screen,Heading,Button,Stack} from '@nova/components';export default function View({state,actions}){const save=v=>actions.setState({count:v,prior:state.count});return <Screen><Heading title='${title}'/><Stack><p>Points: {state.count}</p><Button onPress={()=>save(state.count+1)}>Add one</Button><Button onPress={()=>save(Math.max(0,state.count-1))}>Subtract one</Button><Button onPress={()=>actions.setState({count:state.prior,prior:state.count})}>Undo</Button></Stack></Screen>}`;
const artifact=(id,title)=>({id,definition:{id:'generated-'+id,version:1,title,description:'Authored harness fixture',examples:[],paramsSchema:{type:'object',properties:{},additionalProperties:false},dataAdapters:[],actions:[],renderer:'generated',artifactID:id,liveUpdate:{mode:'local',pauseWhenHidden:true}},source:source(title),initialParams:{},examples:[{}],sources:[],stateSchema:{type:'object',properties:{count:{type:'integer'},prior:{type:'integer'}},required:['count','prior'],additionalProperties:false},initialState:{count:0,prior:0}});
const report={version:1,evidenceKind:'authored-harness',status:'completed',partition:'calibration',corpusSHA256:createHash('sha256').update(corpusBytes).digest('hex'),plannedCaseIDs:tasks.map(t=>t.id),boundary:'Authored harness fixtures, NOT generated-model evidence',results:tasks.map((task,i)=>({caseID:task.id,task,status:'artifacts-validated',generationMS:null,revisionMS:null,costUSD:null,repairAttempts:0,artifact:artifact(task.id,i?'Wrong heading':'Team Score'),editedArtifact:artifact(task.id+'-edit','Team Score Plus')}))};
// Deliberately broken second tool paints but cannot satisfy its Sets behavior.
await mkdir(new URL('.',`file://${output}`).pathname,{recursive:true});
await writeFile(output,JSON.stringify(report,null,2));
